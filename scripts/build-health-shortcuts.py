#!/usr/bin/env python3
"""
Generate and Apple-sign the iPhone Shortcuts bundled with Health Planner:
- 3 one-way VPS -> Apple Health writeback shortcuts
- 1 Apple Watch yesterday -> VPS daily 12:00 upload shortcut

Must run on macOS with `/usr/bin/plutil` and `/usr/bin/shortcuts sign --mode anyone`
so Ubuntu/Docker deployments can serve valid signed `.shortcut` downloads directly.
"""

from __future__ import annotations

import argparse
import base64
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from typing import Any

NAMESPACE = uuid.UUID("7e6a32a2-9214-4d8a-9b9c-3a6a8c0e4401")
ROOT_DIR = Path(__file__).resolve().parents[1]
OUTPUT_DIR = ROOT_DIR / "src" / "health-planner" / "shortcuts"
OBJ_REPLACEMENT = "\uFFFC"
# Generated picker values; the nutrition labels are backed by an iOS export
# (see docs/health-planner.md).
HEALTH_LOG_UNITS = {
    "Dietary Calories": "kcal",
    "Protein": "g",
    "Carbohydrates": "g",
    "Total Fat": "g",
    "Weight": "kg",
    "Body Fat Percentage": "%",
}
# Core Apple Watch Activity, Vitals, Recovery, and Sleep sample types queried by
# the daily 12:00 yesterday upload shortcut (matched to Apple HealthKit /
# Shortcuts English sample type labels; server normalizes units, filters to the
# Apple Watch source, clips the sleep window, and enforces the exact local day).
WATCH_QUANTITY_METRICS: list[tuple[str, str]] = [
    ("stepCount", "Steps"),
    ("activeEnergyBurned", "Active Calories"),
    ("basalEnergyBurned", "Resting Calories"),
    ("distanceWalkingRunning", "Walking + Running Distance"),
    ("flightsClimbed", "Flights Climbed"),
    ("appleExerciseTime", "Exercise Minutes"),
    ("appleStandTime", "Stand Minutes"),
    ("heartRate", "Heart Rate"),
    ("restingHeartRate", "Resting Heart Rate"),
    ("heartRateVariabilitySDNN", "Heart Rate Variability"),
    ("walkingHeartRateAverage", "Walking Heart Rate Average"),
    ("oxygenSaturation", "Blood Oxygen"),
    ("respiratoryRate", "Respiratory Rate"),
    ("appleSleepingWristTemperature", "Wrist Temperature"),
]
WATCH_GROUPED_HOURLY_METRICS = frozenset({
    "stepCount",
    "activeEnergyBurned",
    "basalEnergyBurned",
    "distanceWalkingRunning",
    "flightsClimbed",
    "appleExerciseTime",
    "appleStandTime",
})
WATCH_GROUPED_HOURLY_SAMPLE_TYPES = frozenset(
    label for key, label in WATCH_QUANTITY_METRICS if key in WATCH_GROUPED_HOURLY_METRICS
)
WATCH_SLEEP_SAMPLE_TYPE = "Sleep"
WATCH_FIND_SAMPLE_TYPES = {label for _, label in WATCH_QUANTITY_METRICS} | {WATCH_SLEEP_SAMPLE_TYPE}
WATCH_DETAIL_PROPERTIES = {"Start Date", "End Date", "Value", "Unit", "Source"}
ADJUST_DATE_UNITS = frozenset({"sec", "min", "hr", "days", "weeks", "months", "years"})
WATCH_SHARING_SETTINGS = "设置 → App → 快捷指令 → 高级 → 允许共享大量数据"
# A full result is treated as potentially truncated, even if it is exactly this size.
WATCH_SAMPLE_LIMIT = 80


def make_uuid(scope: str, key: str) -> str:
    return str(uuid.uuid5(NAMESPACE, f"{scope}:{key}")).upper()


def action_output_ref(output_uuid: str, output_name: str) -> dict[str, Any]:
    return {
        "OutputName": output_name,
        "OutputUUID": output_uuid,
        "Type": "ActionOutput",
    }


def variable_ref(name: str) -> dict[str, Any]:
    return {
        "Type": "Variable",
        "VariableName": name,
    }


def token_attachment(ref: dict[str, Any]) -> dict[str, Any]:
    return {
        "Value": ref,
        "WFSerializationType": "WFTextTokenAttachment",
    }


def conditional_input(ref: dict[str, Any], *, coerce_number: bool = False) -> dict[str, Any]:
    target = dict(ref)
    if coerce_number and (target.get("Type") == "Variable" or target.get("OutputName") == "Dictionary Value"):
        # Dictionary Value outputs default to generic content items; explicit number
        # coercion is required so WorkflowKit unlocks numeric comparison operators.
        target["Aggrandizements"] = [
            {
                "Type": "WFCoercionVariableAggrandizement",
                "CoercionItemClass": "WFNumberContentItem",
            }
        ]
    return {
        "Type": "Variable",
        "Variable": token_attachment(target),
    }


def token_string(parts: list[str | dict[str, Any]]) -> dict[str, Any]:
    """
    Build a WFTextTokenString using UTF-16 code-unit offsets (matching NSString length).
    """
    text_chunks: list[str] = []
    attachments: dict[str, dict[str, Any]] = {}
    utf16_pos = 0
    for part in parts:
        if isinstance(part, str):
            text_chunks.append(part)
            utf16_pos += len(part.encode("utf-16-le")) // 2
        else:
            attachments[f"{{{utf16_pos}, 1}}"] = part
            text_chunks.append(OBJ_REPLACEMENT)
            utf16_pos += 1
    value: dict[str, Any] = {"string": "".join(text_chunks)}
    if attachments:
        value["attachmentsByRange"] = attachments
    return {
        "Value": value,
        "WFSerializationType": "WFTextTokenString",
    }


def dict_text_item(key_name: str, parts: list[str | dict[str, Any]]) -> dict[str, Any]:
    return {
        "WFItemType": 0,
        "WFKey": token_string([key_name]),
        "WFValue": token_string(parts),
    }


def dict_num_item(key_name: str, number_str: str) -> dict[str, Any]:
    return {
        "WFItemType": 3,
        "WFKey": token_string([key_name]),
        "WFValue": token_string([number_str]),
    }


def dict_obj_item(key_name: str, items: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "WFItemType": 1,
        "WFKey": token_string([key_name]),
        "WFValue": dict_field(items),
    }


def dict_field(items: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "Value": {"WFDictionaryFieldValueItems": items},
        "WFSerializationType": "WFDictionaryFieldValue",
    }


def quantity_field_static_or_var(magnitude_ref: dict[str, Any], unit: str) -> dict[str, Any]:
    return {
        "Value": {
            # A quantity embeds the attachment itself, not a parameter-state
            # wrapper. See SwiftShortcuts HealthSampleMeasurement.encode.
            "Magnitude": dict(magnitude_ref),
            "Unit": unit,
        },
        "WFSerializationType": "WFQuantityFieldValue",
    }


def quantity_unit_only(unit: str) -> dict[str, Any]:
    return {
        "Value": {"Unit": unit},
        "WFSerializationType": "WFQuantityFieldValue",
    }


def action(identifier: str, params: dict[str, Any]) -> dict[str, Any]:
    return {
        "WFWorkflowActionIdentifier": identifier,
        "WFWorkflowActionParameters": params,
    }


def act_text(uid: str | None, text: str) -> dict[str, Any]:
    params: dict[str, Any] = {"WFTextActionText": text}
    if uid:
        params["UUID"] = uid
    return action("is.workflow.actions.gettext", params)


def act_comment(text: str) -> dict[str, Any]:
    return action("is.workflow.actions.comment", {
        "WFCommentActionText": text,
    })


def act_nothing() -> dict[str, Any]:
    return action("is.workflow.actions.nothing", {})


def act_number(uid: str, number_str: str) -> dict[str, Any]:
    return action("is.workflow.actions.number", {
        "UUID": uid,
        "WFNumberActionNumber": number_str,
    })


def act_math_add(uid: str, input_ref: dict[str, Any], operand_str: str) -> dict[str, Any]:
    return action("is.workflow.actions.math", {
        "UUID": uid,
        "WFInput": token_attachment(input_ref),
        "WFMathOperation": "+",
        "WFMathOperand": operand_str,
    })


def act_adjust_date(
    uid: str,
    operation: str,
    date_ref: dict[str, Any],
    magnitude: int,
    unit: str,
) -> dict[str, Any]:
    if operation not in {"Add", "Subtract"}:
        raise ValueError(f"Unsupported Adjust Date operation: {operation!r}")
    if unit not in ADJUST_DATE_UNITS:
        raise ValueError(f"Unsupported Adjust Date unit: {unit!r}")
    return action("is.workflow.actions.adjustdate", {
        "UUID": uid,
        "WFAdjustOperation": operation,
        "WFDate": token_string([date_ref]),
        "WFDuration": {
            "Value": {"Magnitude": str(magnitude), "Unit": unit},
            "WFSerializationType": "WFQuantityFieldValue",
        },
    })


def act_adjust_date_subtract_days(uid: str, date_ref: dict[str, Any], days: int) -> dict[str, Any]:
    return act_adjust_date(uid, "Subtract", date_ref, days, "days")


def act_format_date(uid: str, custom_format: str, date_ref: dict[str, Any] | None = None) -> dict[str, Any]:
    params: dict[str, Any] = {
        "UUID": uid,
        "WFDateFormatStyle": "Custom",
        "WFDateFormat": custom_format,
    }
    if date_ref is not None:
        params["WFDate"] = token_string([date_ref])
    return action("is.workflow.actions.format.date", params)


def act_combine_text(uid: str, input_ref: dict[str, Any], separator: str = "New Lines") -> dict[str, Any]:
    return action("is.workflow.actions.text.combine", {
        "UUID": uid,
        "WFTextSeparator": separator,
        "text": token_attachment(input_ref),
    })


def act_find_health_between(
    uid: str,
    sample_type: str,
    start_var_name: str,
    end_var_name: str,
    *,
    group_by: str | None = None,
    limit: int | None = None,
) -> dict[str, Any]:
    def date_filter(start: str, end: str) -> dict[str, Any]:
        return {
            "Bounded": True,
            "Operator": 1003,
            "Property": "Start Date",
            "Removable": False,
            "Values": {
                "Date": token_attachment(variable_ref(start)),
                "AnotherDate": token_attachment(variable_ref(end)),
            },
        }

    params: dict[str, Any] = {
        "UUID": uid,
        "WFContentItemFilter": {
            "Value": {
                "WFActionParameterFilterPrefix": 1,
                "WFContentPredicateBoundedDate": False,
                "WFActionParameterFilterTemplates": [
                    {
                        "Bounded": True,
                        "Operator": 4,
                        "Property": "Type",
                        "Removable": False,
                        "Values": {
                            "Enumeration": {
                                "Value": sample_type,
                                "WFSerializationType": "WFStringSubstitutableState",
                            }
                        },
                    },
                    date_filter(start_var_name, end_var_name),
                ],
            },
            "WFSerializationType": "WFContentPredicateTableTemplate",
        },
    }
    if group_by:
        params["WFHKSampleFilteringGroupBy"] = group_by
        params["WFHKSampleFilteringFillMissing"] = False
    if limit is not None:
        params["WFContentItemLimitEnabled"] = True
        params["WFContentItemLimitNumber"] = limit
        params["WFContentItemSortProperty"] = "Start Date"
        params["WFContentItemSortOrder"] = "Oldest First"
    return action("is.workflow.actions.filter.health.quantity", params)


def act_health_detail(uid: str, prop: str, input_ref: dict[str, Any]) -> dict[str, Any]:
    return action("is.workflow.actions.properties.health.quantity", {
        "UUID": uid,
        "WFContentItemPropertyName": prop,
        "WFInput": token_attachment(input_ref),
    })


def act_log_health(
    uid: str,
    sample_type: str,
    mag_ref: dict[str, Any],
    unit: str,
    date_ref: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return action("is.workflow.actions.health.quantity.log", {
        "UUID": uid,
        "WFQuantitySampleType": sample_type,
        "WFQuantitySampleQuantity": quantity_field_static_or_var(mag_ref, unit),
        "WFQuantitySampleAdditionalQuantity": quantity_unit_only(unit),
        # A date field uses a token string. WFTextTokenAttachment deserializes
        # to nil in WFDateFieldParameterState, leaving a required field empty.
        "WFQuantitySampleDate": token_string([date_ref or {"Type": "CurrentDate"}]),
    })


def act_date_specified(uid: str, date_parts: list[str | dict[str, Any]]) -> dict[str, Any]:
    return action("is.workflow.actions.date", {
        "UUID": uid,
        "WFDateActionMode": "Specified Date",
        "WFDateActionDate": token_string(date_parts),
    })


def act_date_current(uid: str) -> dict[str, Any]:
    return action("is.workflow.actions.date", {
        "UUID": uid,
        "WFDateActionMode": "Current Date",
    })


def act_http_json(
    uid: str,
    method: str,
    url_parts: list[str | dict[str, Any]],
    token_ref: dict[str, Any],
    json_items: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    params: dict[str, Any] = {
        "UUID": uid,
        "WFURL": token_string(url_parts),
        "WFHTTPMethod": method,
        "ShowHeaders": True,
        "WFHTTPHeaders": dict_field([
            dict_text_item("Authorization", ["Bearer ", token_ref]),
            dict_text_item("Content-Type", ["application/json"]),
        ]),
    }
    if method != "GET":
        params["WFHTTPBodyType"] = "JSON"
        params["WFJSONValues"] = dict_field(json_items or [])
    return action("is.workflow.actions.downloadurl", params)


def act_detect_dict(uid: str, input_ref: dict[str, Any]) -> dict[str, Any]:
    return action("is.workflow.actions.detect.dictionary", {
        "UUID": uid,
        "WFInput": token_attachment(input_ref),
    })


def act_get_clipboard(uid: str) -> dict[str, Any]:
    return action("is.workflow.actions.getclipboard", {
        "UUID": uid,
    })


def act_detect_images(uid: str, input_ref: dict[str, Any]) -> dict[str, Any]:
    return action("is.workflow.actions.detect.images", {
        "UUID": uid,
        "WFInput": token_attachment(input_ref),
    })


def act_detect_text(uid: str, input_ref: dict[str, Any]) -> dict[str, Any]:
    return action("is.workflow.actions.detect.text", {
        "UUID": uid,
        "WFInput": token_attachment(input_ref),
    })


def act_replace_text(
    uid: str,
    find: str,
    replace: str,
    input_ref: dict[str, Any],
    *,
    regex: bool = True,
) -> dict[str, Any]:
    return action("is.workflow.actions.text.replace", {
        "UUID": uid,
        "WFReplaceTextFind": find,
        "WFReplaceTextReplace": replace,
        "WFReplaceTextCaseSensitive": False,
        "WFReplaceTextRegularExpression": regex,
        "WFInput": token_string([input_ref]),
    })


def build_config_header_actions(
    scope: str,
    comment_text: str,
) -> tuple[list[dict[str, Any]], dict[str, Any], dict[str, Any]]:
    """
    Keep Comment(0), Server URL(1), Token(2) at fixed ActionIndex positions for
    WFWorkflowImportQuestions, then strip copied labels/trailing slashes/whitespace.
    """
    u_url = make_uuid(scope, "url")
    u_tok = make_uuid(scope, "tok")
    u_url_clean = make_uuid(scope, "url_clean")
    u_tok_clean = make_uuid(scope, "tok_clean")
    actions = [
        act_comment(comment_text),
        act_text(u_url, "http://你的服务器地址:端口"),
        act_text(u_tok, ""),
        act_replace_text(
            u_url_clean,
            r"^\s*(?:服务器地址[:：]\s*)?|[/\s]+$",
            "",
            action_output_ref(u_url, "Text"),
        ),
        act_replace_text(
            u_tok_clean,
            r"^\s*(?:个人同步\s*Token[:：]\s*)?|\s+$",
            "",
            action_output_ref(u_tok, "Text"),
        ),
    ]
    return (
        actions,
        action_output_ref(u_url_clean, "Updated Text"),
        action_output_ref(u_tok_clean, "Updated Text"),
    )


def act_set_variable(var_name: str, input_ref: dict[str, Any]) -> dict[str, Any]:
    return action("is.workflow.actions.setvariable", {
        "WFVariableName": var_name,
        "WFInput": token_attachment(input_ref),
    })


def act_append_variable(var_name: str, input_ref: dict[str, Any]) -> dict[str, Any]:
    return action("is.workflow.actions.appendvariable", {
        "WFVariableName": var_name,
        "WFInput": token_attachment(input_ref),
    })


def act_dict_value(uid: str | None, key: str, input_ref: dict[str, Any]) -> dict[str, Any]:
    params: dict[str, Any] = {
        "WFGetDictionaryValueType": "Value",
        "WFDictionaryKey": key,
        "WFInput": token_attachment(input_ref),
    }
    if uid:
        params["UUID"] = uid
    return action("is.workflow.actions.getvalueforkey", params)


def act_count(uid: str, input_ref: dict[str, Any]) -> dict[str, Any]:
    return action("is.workflow.actions.count", {
        "UUID": uid,
        "WFCountType": "Items",
        "Input": token_attachment(input_ref),
    })


def act_notify(uid: str, title: str, body_parts: list[str | dict[str, Any]]) -> dict[str, Any]:
    return action("is.workflow.actions.notification", {
        "UUID": uid,
        "WFNotificationActionTitle": title,
        "WFNotificationActionBody": token_string(body_parts),
        "WFNotificationActionSound": True,
    })


def act_if_gt(group_id: str, input_ref: dict[str, Any], number_str: str) -> dict[str, Any]:
    return action("is.workflow.actions.conditional", {
        "GroupingIdentifier": group_id,
        "WFControlFlowMode": 0,
        "WFCondition": 2,
        "WFNumberValue": number_str,
        "WFInput": conditional_input(input_ref, coerce_number=True),
    })


def act_if_has_value(group_id: str, input_ref: dict[str, Any]) -> dict[str, Any]:
    return action("is.workflow.actions.conditional", {
        "GroupingIdentifier": group_id,
        "WFControlFlowMode": 0,
        "WFCondition": 100,
        "WFInput": conditional_input(input_ref),
    })


def act_if_date_before(group_id: str, left: dict[str, Any], right: dict[str, Any]) -> dict[str, Any]:
    date_ref = {**left, "Aggrandizements": [
        {"Type": "WFCoercionVariableAggrandizement", "CoercionItemClass": "WFDateContentItem"}
    ]}
    return action("is.workflow.actions.conditional", {
        "GroupingIdentifier": group_id,
        "WFControlFlowMode": 0,
        "WFCondition": 0,
        "WFInput": conditional_input(date_ref),
        "WFDate": token_attachment(right),
    })


def act_if_text_equals(group_id: str, input_ref: dict[str, Any], expected: str) -> dict[str, Any]:
    text_ref = {**input_ref, "Aggrandizements": [
        {"Type": "WFCoercionVariableAggrandizement", "CoercionItemClass": "WFStringContentItem"}
    ]}
    return action("is.workflow.actions.conditional", {
        "GroupingIdentifier": group_id,
        "WFControlFlowMode": 0,
        "WFCondition": 4,
        "WFInput": conditional_input(text_ref),
        "WFConditionalActionString": expected,
    })


def act_otherwise(group_id: str) -> dict[str, Any]:
    return action("is.workflow.actions.conditional", {
        "GroupingIdentifier": group_id,
        "WFControlFlowMode": 1,
    })


def act_end_if(group_id: str) -> dict[str, Any]:
    return action("is.workflow.actions.conditional", {
        "GroupingIdentifier": group_id,
        "WFControlFlowMode": 2,
    })


def wrap_workflow(
    name: str,
    glyph: int,
    color: int,
    actions: list[dict[str, Any]],
    *,
    url_action_index: int | None = None,
    url_question: str = "第一步：粘贴 QQ 发给你的服务器地址（例如 http://你的IP:3080；注意保持 http://，不要改成 https://）",
    token_action_index: int | None = None,
    extra_import_questions: list[dict[str, Any]] | None = None,
    has_shortcut_input: bool = False,
    input_classes: list[str] | None = None,
    workflow_types: list[str] | None = None,
) -> dict[str, Any]:
    import_questions: list[dict[str, Any]] = []
    if url_action_index is not None:
        import_questions.append({
            "ActionIndex": url_action_index,
            "Category": "Parameter",
            "DefaultValue": "",
            "ParameterKey": "WFTextActionText",
            "Text": url_question,
        })
    if token_action_index is not None:
        import_questions.append({
            "ActionIndex": token_action_index,
            "Category": "Parameter",
            "DefaultValue": "",
            "ParameterKey": "WFTextActionText",
            "Text": "第二步：粘贴个人同步 Token（QQ 私聊发送「/健康 同步」会单独发给你一条纯 Token 消息）",
        })
    if extra_import_questions:
        import_questions.extend(extra_import_questions)
    return {
        "WFWorkflowActions": actions,
        "WFWorkflowClientVersion": "2700.0.4",
        "WFWorkflowHasOutputFallback": False,
        "WFWorkflowHasShortcutInputVariables": has_shortcut_input,
        "WFWorkflowIcon": {
            "WFWorkflowIconGlyphNumber": glyph,
            "WFWorkflowIconStartColor": color,
        },
        "WFWorkflowImportQuestions": import_questions,
        "WFWorkflowInputContentItemClasses": input_classes or [],
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowName": name,
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowTypes": workflow_types or [],
    }


def build_health_items_loop_actions(
    s: str,
    r_items: dict[str, Any],
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Loop over health sync item dicts, write each metric at loggedAtIso, and collect ids."""
    g_loop = make_uuid(s, "loop")
    u_loop_end = make_uuid(s, "loop_end")
    r_rep = variable_ref("Repeat Item")

    u_iso = make_uuid(s, "loop_iso")
    u_date_spec = make_uuid(s, "loop_date_spec")
    u_date_cur = make_uuid(s, "loop_date_cur")
    u_cal = make_uuid(s, "loop_cal")
    u_pro = make_uuid(s, "loop_pro")
    u_carb = make_uuid(s, "loop_carb")
    u_fat = make_uuid(s, "loop_fat")
    u_weight = make_uuid(s, "loop_weight")
    u_bf = make_uuid(s, "loop_bf")
    g_iso = make_uuid(s, "if_iso")
    g_cal = make_uuid(s, "if_cal")
    g_pro = make_uuid(s, "if_pro")
    g_carb = make_uuid(s, "if_carb")
    g_fat = make_uuid(s, "if_fat")
    g_weight = make_uuid(s, "if_weight")
    g_bf = make_uuid(s, "if_bf")
    u_zero = make_uuid(s, "write_zero")
    u_one = make_uuid(s, "write_one")
    g_written = make_uuid(s, "if_health_written")

    r_iso = action_output_ref(u_iso, "Dictionary Value")
    r_sample_date = variable_ref("SampleDate")
    metrics = [
        ("calories", u_cal, g_cal, "log_cal", "Dietary Calories"),
        ("proteinG", u_pro, g_pro, "log_pro", "Protein"),
        ("carbsG", u_carb, g_carb, "log_carb", "Carbohydrates"),
        ("fatG", u_fat, g_fat, "log_fat", "Total Fat"),
        ("weightKg", u_weight, g_weight, "log_weight", "Weight"),
        ("bodyFatPct", u_bf, g_bf, "log_bf", "Body Fat Percentage"),
    ]
    r_zero = action_output_ref(u_zero, "Number")
    r_one = action_output_ref(u_one, "Number")
    r_written = variable_ref("HealthRecordWritten")

    loop_actions = [
        action("is.workflow.actions.number", {"UUID": u_zero, "WFNumberActionNumber": "0"}),
        action("is.workflow.actions.number", {"UUID": u_one, "WFNumberActionNumber": "1"}),
        action("is.workflow.actions.repeat.each", {
            "GroupingIdentifier": g_loop,
            "WFControlFlowMode": 0,
            "WFInput": token_attachment(r_items),
        }),
        act_set_variable("HealthRecordWritten", r_zero),
        act_dict_value(u_iso, "loggedAtIso", r_rep),
        act_if_has_value(g_iso, r_iso),
        act_date_specified(u_date_spec, [r_iso]),
        act_set_variable("SampleDate", action_output_ref(u_date_spec, "Date")),
        act_otherwise(g_iso),
        act_date_current(u_date_cur),
        act_set_variable("SampleDate", action_output_ref(u_date_cur, "Date")),
        act_end_if(g_iso),
    ]
    for field, value_id, guard_id, log_key, sample_type in metrics:
        ref = action_output_ref(value_id, "Dictionary Value")
        loop_actions.extend([
            act_dict_value(value_id, field, r_rep),
            act_if_gt(guard_id, ref, "0"),
            act_log_health(make_uuid(s, log_key), sample_type, ref, HEALTH_LOG_UNITS[sample_type], date_ref=r_sample_date),
            act_set_variable("HealthRecordWritten", r_one),
            act_end_if(guard_id),
        ])
    loop_actions.extend([
        # An item that skipped all Log Health Sample actions must not be acknowledged.
        act_if_gt(g_written, r_written, "0"),
        act_dict_value(None, "id", r_rep),
        act_otherwise(g_written),
        action("is.workflow.actions.nothing", {}),
        act_end_if(g_written),
        action("is.workflow.actions.repeat.each", {
            "UUID": u_loop_end,
            "GroupingIdentifier": g_loop,
            "WFControlFlowMode": 2,
        }),
    ])
    return loop_actions, action_output_ref(u_loop_end, "Repeat Results")


def build_pending_health_write_actions(
    s: str, r_url: dict[str, Any], r_tok: dict[str, Any], *, report_empty: bool,
) -> list[dict[str, Any]]:
    """Write back queued samples using the configuration from the caller."""
    u_http_get = make_uuid(s, "http_get")
    u_dict = make_uuid(s, "dict")
    u_ok = make_uuid(s, "ok")
    u_items = make_uuid(s, "items")
    u_count = make_uuid(s, "count")
    u_http_ack = make_uuid(s, "http_ack")
    u_ack_dict = make_uuid(s, "ack_dict")
    u_ack_ok = make_uuid(s, "ack_ok")
    u_acked = make_uuid(s, "acked")
    u_remaining = make_uuid(s, "remaining")
    u_written_count = make_uuid(s, "written_count")
    g_api_ok = make_uuid(s, "if_api_ok")
    g_has_items = make_uuid(s, "if_has_items")
    g_ack_ok = make_uuid(s, "if_ack_ok")
    g_has_written = make_uuid(s, "if_has_written")

    r_http_get = action_output_ref(u_http_get, "Contents of URL")
    r_dict = action_output_ref(u_dict, "Dictionary")
    r_ok = action_output_ref(u_ok, "Dictionary Value")
    r_items = action_output_ref(u_items, "Dictionary Value")
    r_count = action_output_ref(u_count, "Count")
    r_http_ack = action_output_ref(u_http_ack, "Contents of URL")
    r_ack_dict = action_output_ref(u_ack_dict, "Dictionary")
    r_ack_ok = action_output_ref(u_ack_ok, "Dictionary Value")
    r_acked = action_output_ref(u_acked, "Dictionary Value")
    r_remaining = action_output_ref(u_remaining, "Dictionary Value")
    loop_actions, r_repeat_results = build_health_items_loop_actions(s, r_items)

    return [
        act_http_json(u_http_get, "GET", [r_url, "/bridge/health/pending?limit=50"], r_tok),
        act_detect_dict(u_dict, r_http_get),
        act_dict_value(u_ok, "ok", r_dict),
        act_if_has_value(g_api_ok, r_ok),
        act_dict_value(u_items, "items", r_dict),
        act_count(u_count, r_items),
        act_if_gt(g_has_items, r_count, "0"),
        *loop_actions,
        act_count(u_written_count, r_repeat_results),
        act_if_gt(g_has_written, action_output_ref(u_written_count, "Count"), "0"),
        act_http_json(
            u_http_ack,
            "POST",
            [r_url, "/bridge/health/ack"],
            r_tok,
            [dict_text_item("ids", [r_repeat_results])],
        ),
        act_detect_dict(u_ack_dict, r_http_ack),
        act_dict_value(u_ack_ok, "ok", r_ack_dict),
        act_if_has_value(g_ack_ok, r_ack_ok),
        act_dict_value(u_acked, "acked", r_ack_dict),
        act_dict_value(u_remaining, "remaining", r_ack_dict),
        act_notify(
            make_uuid(s, "notify_ok"),
            "🍎 已写回 Apple 健康",
            ["服务端确认 ", r_acked, " 条记录已按原日期写回，剩余待写回 ", r_remaining, " 条。"],
        ),
        act_otherwise(g_ack_ok),
        act_notify(
            make_uuid(s, "notify_ack_err"),
            "⚠️ 写回确认失败",
            ["已尝试写入 Apple 健康，但服务端出队确认异常：", r_http_ack],
        ),
        act_end_if(g_ack_ok),
        act_otherwise(g_has_written),
        act_notify(make_uuid(s, "notify_skipped"), "未写入 Apple 健康", ["未生成健康样本，待同步记录仍在 Bot 中。"]),
        act_end_if(g_has_written),
        *([act_otherwise(g_has_items), act_notify(
            make_uuid(s, "notify_empty"),
            "暂无待写回记录",
            ["VPS 端当前没有待同步记录；如需补写更早数据，请在健康监看选择日期入队或导出。"],
        )] if report_empty else []),
        act_end_if(g_has_items),
        act_otherwise(g_api_ok),
        act_notify(
            make_uuid(s, "notify_api_err"),
            "⚠️ 拉取待同步记录失败",
            ["请检查个人同步 Token 或服务器地址，服务返回：", r_http_get],
        ),
        act_end_if(g_api_ok),
    ]


def build_meals_bot_to_apple() -> dict[str, Any]:
    s = "meals-bot-to-apple"
    header_actions, r_url, r_tok = build_config_header_actions(
        s,
        "从 VPS / QQ Bot 单向拉取待写回 Apple 健康的饮食与体重/体脂记录，按原记录时间写入后确认出队（每次最多 50 条，可设 iPhone 定时自动化）。",
    )
    return wrap_workflow(
        "Bot 记餐写回 Apple 健康",
        59754,
        431817727,
        [*header_actions, *build_pending_health_write_actions(s, r_url, r_tok, report_empty=True)],
        url_action_index=1,
        token_action_index=2,
    )


def build_import_unsynced_to_apple() -> dict[str, Any]:
    s = "import-unsynced-to-apple"
    g_ext = make_uuid(s, "if_ext_input")
    u_clip = make_uuid(s, "clip")
    u_dict = make_uuid(s, "dict")
    u_items = make_uuid(s, "items")
    u_count = make_uuid(s, "count")
    u_written_count = make_uuid(s, "written_count")
    g_has_items = make_uuid(s, "if_has_items")
    g_has_written = make_uuid(s, "if_has_written")

    r_ext_input = {"Type": "ExtensionInput"}
    r_raw = variable_ref("RawPacket")
    r_dict = action_output_ref(u_dict, "Dictionary")
    r_items = action_output_ref(u_items, "Dictionary Value")
    r_count = action_output_ref(u_count, "Count")
    loop_actions, r_written_ids = build_health_items_loop_actions(s, r_items)
    r_written_count = action_output_ref(u_written_count, "Count")

    actions = [
        act_comment(
            "免配置导入未同步记录到 Apple 健康：无需填写服务器地址与个人 Token。优先读取健康监看后台「一键唤起」传入的数据包，或读取剪贴板中的未同步 JSON，按各条记录原时间写入 Apple 健康。"
        ),
        act_if_has_value(g_ext, r_ext_input),
        act_set_variable("RawPacket", r_ext_input),
        act_otherwise(g_ext),
        act_get_clipboard(u_clip),
        act_set_variable("RawPacket", action_output_ref(u_clip, "Clipboard")),
        act_end_if(g_ext),
        act_detect_dict(u_dict, r_raw),
        act_dict_value(u_items, "items", r_dict),
        act_count(u_count, r_items),
        act_if_gt(g_has_items, r_count, "0"),
        *loop_actions,
        act_count(u_written_count, r_written_ids),
        act_if_gt(g_has_written, r_written_count, "0"),
        act_notify(
            make_uuid(s, "notify_ok"),
            "🍎 已写入 Apple 健康",
            ["已按原日期写入 ", r_written_count, " / ", r_count, " 条。全部写入后，再回到健康监看标记本次导出已写回。"],
        ),
        act_otherwise(g_has_written),
        act_notify(make_uuid(s, "notify_skipped"), "未写入 Apple 健康", ["本次没有生成健康样本，请先核对待同步数据。"]),
        act_end_if(g_has_written),
        act_otherwise(g_has_items),
        act_notify(
            make_uuid(s, "notify_empty"),
            "未读取到未同步数据包",
            ["请先在健康监看后台点「一键唤起快捷指令」，或先复制未同步数据包 JSON 后再运行。"],
        ),
        act_end_if(g_has_items),
    ]
    return wrap_workflow(
        "导入未同步记录到Apple健康",
        59754,
        4274264319,
        actions,
        has_shortcut_input=True,
        input_classes=["WFStringContentItem", "WFGenericFileContentItem"],
        workflow_types=["ActionExtension"],
    )


def build_quick_log_meal() -> dict[str, Any]:
    s = "quick-log-meal"
    g_mode = make_uuid(s, "menu_mode")

    header_actions, r_url, r_tok = build_config_header_actions(
        s,
        "桌面一键记一餐：优先支持直接识别剪贴板中复制的菜名/外卖文字或截图，也支持粘贴编辑、拍照与相册选图，调用 DeepSeek / 识图估算热量与营养并写入 Apple 健康。",
    )
    r_resp_var = variable_ref("LogResponse")

    u_clip = make_uuid(s, "clip")
    u_clip_imgs = make_uuid(s, "clip_imgs")
    u_clip_cnt = make_uuid(s, "clip_img_cnt")
    g_clip_img = make_uuid(s, "if_clip_img")
    u_clip_r = make_uuid(s, "clip_resize")
    u_clip_c = make_uuid(s, "clip_conv")
    u_clip_b = make_uuid(s, "clip_b64")
    u_clip_img_http = make_uuid(s, "clip_img_http")
    u_clip_txt = make_uuid(s, "clip_txt")
    g_clip_txt = make_uuid(s, "if_clip_txt")
    u_clip_txt_http = make_uuid(s, "clip_txt_http")
    u_ask_empty = make_uuid(s, "ask_empty")
    u_empty_http = make_uuid(s, "empty_http")

    u_clip2 = make_uuid(s, "clip2")
    u_clip2_txt = make_uuid(s, "clip2_txt")
    u_ask = make_uuid(s, "ask_food")
    u_text_http = make_uuid(s, "http_text")

    u_cam = make_uuid(s, "take_photo")
    u_cam_r = make_uuid(s, "cam_resize")
    u_cam_c = make_uuid(s, "cam_conv")
    u_cam_b = make_uuid(s, "cam_b64")
    u_pick = make_uuid(s, "select_photo")
    u_pick_r = make_uuid(s, "pick_resize")
    u_pick_c = make_uuid(s, "pick_conv")
    u_pick_b = make_uuid(s, "pick_b64")

    u_resp_dict = make_uuid(s, "resp_dict")
    u_cal = make_uuid(s, "cal")
    u_pro = make_uuid(s, "pro")
    u_carb = make_uuid(s, "carb")
    u_fat = make_uuid(s, "fat")
    u_id = make_uuid(s, "id")
    u_note = make_uuid(s, "note")

    g_ok = make_uuid(s, "if_ok")
    g_cal = make_uuid(s, "if_cal")
    g_pro = make_uuid(s, "if_pro")
    g_carb = make_uuid(s, "if_carb")
    g_fat = make_uuid(s, "if_fat")

    r_dict = action_output_ref(u_resp_dict, "Dictionary")
    r_cal = action_output_ref(u_cal, "Dictionary Value")
    r_pro = action_output_ref(u_pro, "Dictionary Value")
    r_carb = action_output_ref(u_carb, "Dictionary Value")
    r_fat = action_output_ref(u_fat, "Dictionary Value")
    r_id = action_output_ref(u_id, "Dictionary Value")
    r_note = action_output_ref(u_note, "Dictionary Value")

    def image_to_log_actions(tag: str, src_ref: dict[str, Any], u_r: str, u_c: str, u_b: str, u_http: str) -> list[dict[str, Any]]:
        return [
            action("is.workflow.actions.image.resize", {
                "UUID": u_r,
                "WFImageResizeKey": "Longest Edge",
                "WFImageResizeLength": 1024,
                "WFImage": token_attachment(src_ref),
            }),
            action("is.workflow.actions.image.convert", {
                "UUID": u_c,
                "WFImageFormat": "JPEG",
                "WFImageCompressionQuality": 0.72,
                "WFImagePreserveMetadata": False,
                "WFInput": token_attachment(action_output_ref(u_r, "Resized Image")),
            }),
            action("is.workflow.actions.base64encode", {
                "UUID": u_b,
                "WFEncodeMode": "Encode",
                "WFBase64LineBreakMode": "None",
                "WFInput": token_attachment(action_output_ref(u_c, "Converted Image")),
            }),
            act_http_json(
                u_http,
                "POST",
                [r_url, "/bridge/health/log"],
                r_tok,
                [
                    dict_text_item("mealType", ["auto"]),
                    dict_text_item("imageBase64", [action_output_ref(u_b, "Base64 Encoded")]),
                ],
            ),
            act_set_variable("LogResponse", action_output_ref(u_http, "Contents of URL")),
        ]

    mode_labels = [
        "识别剪贴板内容（文字 / 截图）",
        "粘贴或输入文字（自动带入剪贴板）",
        "拍照识别食物",
        "从相册选照片",
    ]
    r_clip = action_output_ref(u_clip, "Clipboard")
    r_clip_imgs = action_output_ref(u_clip_imgs, "Images")
    r_clip_cnt = action_output_ref(u_clip_cnt, "Count")
    r_clip_txt = action_output_ref(u_clip_txt, "Text")
    r_clip2 = action_output_ref(u_clip2, "Clipboard")
    r_clip2_txt = action_output_ref(u_clip2_txt, "Text")

    actions: list[dict[str, Any]] = [
        *header_actions,
        action("is.workflow.actions.choosefrommenu", {
            "GroupingIdentifier": g_mode,
            "WFControlFlowMode": 0,
            "WFMenuPrompt": "如何记这一餐？",
            "WFMenuItems": mode_labels,
        }),
        # Case 1: One-tap recognize whatever was just copied (screenshot or text)
        action("is.workflow.actions.choosefrommenu", {
            "GroupingIdentifier": g_mode,
            "WFControlFlowMode": 1,
            "WFMenuItemTitle": mode_labels[0],
        }),
        act_get_clipboard(u_clip),
        act_detect_images(u_clip_imgs, r_clip),
        act_count(u_clip_cnt, r_clip_imgs),
        act_if_gt(g_clip_img, r_clip_cnt, "0"),
        *image_to_log_actions("clip_img", r_clip_imgs, u_clip_r, u_clip_c, u_clip_b, u_clip_img_http),
        act_otherwise(g_clip_img),
        act_detect_text(u_clip_txt, r_clip),
        act_if_has_value(g_clip_txt, r_clip_txt),
        act_http_json(
            u_clip_txt_http,
            "POST",
            [r_url, "/bridge/health/log"],
            r_tok,
            [
                dict_text_item("mealType", ["auto"]),
                dict_text_item("text", [r_clip_txt]),
            ],
        ),
        act_set_variable("LogResponse", action_output_ref(u_clip_txt_http, "Contents of URL")),
        act_otherwise(g_clip_txt),
        action("is.workflow.actions.ask", {
            "UUID": u_ask_empty,
            "WFAskActionPrompt": "剪贴板为空，请粘贴或输入吃了什么（如：牛肉面 1 碗）：",
            "WFInputType": "Text",
        }),
        act_http_json(
            u_empty_http,
            "POST",
            [r_url, "/bridge/health/log"],
            r_tok,
            [
                dict_text_item("mealType", ["auto"]),
                dict_text_item("text", [action_output_ref(u_ask_empty, "Provided Input")]),
            ],
        ),
        act_set_variable("LogResponse", action_output_ref(u_empty_http, "Contents of URL")),
        act_end_if(g_clip_txt),
        act_end_if(g_clip_img),
        # Case 2: Paste / edit text pre-populated with clipboard text
        action("is.workflow.actions.choosefrommenu", {
            "GroupingIdentifier": g_mode,
            "WFControlFlowMode": 1,
            "WFMenuItemTitle": mode_labels[1],
        }),
        act_get_clipboard(u_clip2),
        act_detect_text(u_clip2_txt, r_clip2),
        action("is.workflow.actions.ask", {
            "UUID": u_ask,
            "WFAskActionPrompt": "粘贴或修改这一餐吃了什么（可在开头写 早/中/晚）：",
            "WFInputType": "Text",
            "WFAskActionDefaultAnswer": token_string([r_clip2_txt]),
        }),
        act_http_json(
            u_text_http,
            "POST",
            [r_url, "/bridge/health/log"],
            r_tok,
            [
                dict_text_item("mealType", ["auto"]),
                dict_text_item("text", [action_output_ref(u_ask, "Provided Input")]),
            ],
        ),
        act_set_variable("LogResponse", action_output_ref(u_text_http, "Contents of URL")),
        # Case 3: Camera
        action("is.workflow.actions.choosefrommenu", {
            "GroupingIdentifier": g_mode,
            "WFControlFlowMode": 1,
            "WFMenuItemTitle": mode_labels[2],
        }),
        action("is.workflow.actions.takephoto", {
            "UUID": u_cam,
            "WFCameraCaptureShowPreview": True,
            "WFPhotoCount": 1,
        }),
        *image_to_log_actions("cam", action_output_ref(u_cam, "Photo"), u_cam_r, u_cam_c, u_cam_b, make_uuid(s, "http_cam")),
        # Case 4: Photo library
        action("is.workflow.actions.choosefrommenu", {
            "GroupingIdentifier": g_mode,
            "WFControlFlowMode": 1,
            "WFMenuItemTitle": mode_labels[3],
        }),
        action("is.workflow.actions.selectphoto", {
            "UUID": u_pick,
            "WFSelectMultiplePhotos": False,
        }),
        *image_to_log_actions("pick", action_output_ref(u_pick, "Photos"), u_pick_r, u_pick_c, u_pick_b, make_uuid(s, "http_pick")),
        action("is.workflow.actions.choosefrommenu", {
            "GroupingIdentifier": g_mode,
            "WFControlFlowMode": 2,
        }),
        act_detect_dict(u_resp_dict, r_resp_var),
        act_dict_value(u_id, "id", r_dict),
        act_if_has_value(g_ok, r_id),
        act_dict_value(u_cal, "calories", r_dict),
        act_if_gt(g_cal, r_cal, "0"),
        act_log_health(make_uuid(s, "log_cal"), "Dietary Calories", r_cal, "kcal"),
        act_end_if(g_cal),
        act_dict_value(u_pro, "proteinG", r_dict),
        act_if_gt(g_pro, r_pro, "0"),
        act_log_health(make_uuid(s, "log_pro"), "Protein", r_pro, "g"),
        act_end_if(g_pro),
        act_dict_value(u_carb, "carbsG", r_dict),
        act_if_gt(g_carb, r_carb, "0"),
        act_log_health(make_uuid(s, "log_carb"), "Carbohydrates", r_carb, "g"),
        act_end_if(g_carb),
        act_dict_value(u_fat, "fatG", r_dict),
        act_if_gt(g_fat, r_fat, "0"),
        act_log_health(make_uuid(s, "log_fat"), "Total Fat", r_fat, "g"),
        act_end_if(g_fat),
        act_http_json(
            make_uuid(s, "http_ack"),
            "POST",
            [r_url, "/bridge/health/ack"],
            r_tok,
            [dict_text_item("ids", [r_id])],
        ),
        act_detect_dict(
            make_uuid(s, "ack_dict"),
            action_output_ref(make_uuid(s, "http_ack"), "Contents of URL"),
        ),
        act_dict_value(
            make_uuid(s, "ack_ok"),
            "ok",
            action_output_ref(make_uuid(s, "ack_dict"), "Dictionary"),
        ),
        act_if_has_value(
            make_uuid(s, "if_ack_ok"),
            action_output_ref(make_uuid(s, "ack_ok"), "Dictionary Value"),
        ),
        act_dict_value(u_note, "notificationText", r_dict),
        act_notify(make_uuid(s, "notify_ok"), "✅ 已记餐并写入 Apple 健康", [r_note]),
        act_otherwise(make_uuid(s, "if_ack_ok")),
        act_notify(
            make_uuid(s, "notify_ack_err"),
            "⚠️ 已记餐并写入 Apple 健康（出队确认异常）",
            ["服务端出队确认失败：", action_output_ref(make_uuid(s, "http_ack"), "Contents of URL")],
        ),
        act_end_if(make_uuid(s, "if_ack_ok")),
        act_otherwise(g_ok),
        act_notify(make_uuid(s, "notify_err"), "⚠️ 记餐未成功", [r_resp_var]),
        act_end_if(g_ok),
    ]
    return wrap_workflow(
        "桌面一键记一餐",
        59842,
        4282601983,
        actions,
        url_action_index=1,
        token_action_index=2,
    )


def build_watch_metric_block(
    scope: str,
    metric_key: str,
    sample_type: str,
    *,
    start_var: str,
    end_var: str,
    include_end: bool = False,
    include_unit: bool = True,
    group_by: str | None = None,
) -> list[dict[str, Any]]:
    scope = f"{scope}:{metric_key}"
    columns = [("S", "Start Date"), ("V", "Value")]
    if include_end:
        columns.append(("E", "End Date"))
    if include_unit:
        columns.append(("U", "Unit"))
    columns.append(("Src", "Source"))

    def uid(key: str) -> str:
        return make_uuid(scope, key)

    error_var = f"ReadError_{metric_key}"
    failed_var = f"ReadFailed_{metric_key}"
    defaults = [
        act_set_variable(f"{prefix}_{metric_key}", variable_ref("MissingWatchColumn"))
        for prefix, _ in columns
    ]

    def query(level: str, start: str, end: str, *, limited: bool = True):
        find = uid(f"{level}_find")
        count = uid(f"{level}_count")
        samples = action_output_ref(find, "Health Samples")
        return [
            act_nothing(),
            act_find_health_between(
                find, sample_type, start, end, group_by=group_by,
                limit=WATCH_SAMPLE_LIMIT if limited and not group_by else None,
            ),
            act_count(count, samples),
        ], samples, action_output_ref(count, "Count")

    def mark_incomplete(level: str, explanation: str, window: tuple[str, str] | None = None):
        key = uid(f"{level}_incomplete")
        parts = [f"{sample_type}：{explanation}"]
        actions = []
        if window:
            for suffix, boundary in zip(("start", "end"), window):
                formatted = uid(f"{level}_diagnostic_{suffix}")
                actions.append(act_format_date(formatted, "MM-dd HH:mm:ss ZZZZZ", variable_ref(boundary)))
                parts.extend([" · ", action_output_ref(formatted, "Formatted Date")])
        return [
            *actions,
            action("is.workflow.actions.gettext", {"UUID": key, "WFTextActionText": token_string(parts)}),
            act_set_variable(error_var, action_output_ref(key, "Text")),
            act_set_variable(failed_var, variable_ref("WatchFlagOn")),
        ]

    def check_window(level: str, starts, window: tuple[str, str]):
        actions = []
        for edge, which in enumerate(("First Item", "Last Item")):
            item = uid(f"{level}_edge_{edge}")
            mismatch = uid(f"{level}_outside_{edge}")
            boundary = variable_ref(window[edge])
            actual = action_output_ref(item, "Item from List")
            left, right = (actual, boundary) if edge == 0 else (boundary, actual)
            actions.extend([
                action("is.workflow.actions.getitemfromlist", {
                    "UUID": item, "WFItemSpecifier": which, "WFInput": token_attachment(starts),
                }),
                act_if_date_before(mismatch, left, right),
                *mark_incomplete(f"{level}_outside_{edge}", "iOS 返回了查询时间窗外的样本", window),
                act_end_if(mismatch),
            ])
        return actions

    def read_columns(level: str, samples, count, *, window: tuple[str, str] | None = None):
        present = uid(f"{level}_present")
        actions = [act_if_gt(present, count, "0")]
        for prefix, prop in columns:
            key = f"{level}_{prefix}"
            detail = uid(f"{key}_detail")
            values = action_output_ref(detail, prop)
            actions.append(act_health_detail(detail, prop, samples))
            if prefix in {"S", "E"}:
                if prefix == "S" and window:
                    actions.extend(check_window(level, values, window))
                # Keep Format Date's implicit input connected to the dates list.
                if prefix == "S" and window:
                    actions.append(action("is.workflow.actions.getvariable", {
                        "WFVariable": token_attachment(values),
                    }))
                fmt = uid(f"{key}_date_format")
                actions.append(act_format_date(fmt, "yyyy-MM-dd'T'HH:mm:ss.SSSZZZZZ"))
                values = action_output_ref(fmt, "Formatted Date")
            if window:
                # A missing Source or Unit must not shift the next batch's rows.
                actual = uid(f"{key}_column_count")
                mismatch = uid(f"{key}_mismatch")
                actions.append(act_count(actual, values))
                comparison = act_if_gt(mismatch, count, "0")
                comparison["WFWorkflowActionParameters"].update({
                    "WFCondition": 5,
                    "WFNumberValue": token_attachment(action_output_ref(actual, "Count")),
                })
                actions.extend([
                    comparison,
                    *mark_incomplete(key, f"{prop} 字段数量不一致"),
                    act_end_if(mismatch),
                ])
            combined = uid(f"{key}_text")
            actions.append(act_combine_text(combined, values))
            column_text = action_output_ref(combined, "Combined Text")
            if window:
                actions.append(act_append_variable(f"Batch_{prefix}_{metric_key}", column_text))
            else:
                actions.append(act_set_variable(f"{prefix}_{metric_key}", column_text))
        actions.append(act_end_if(present))
        return actions

    def repeat_windows(level: str, origin: str, ceiling: str, minutes: int, times: int, on_batch):
        group = uid(f"{level}_repeat")
        healthy = uid(f"{level}_healthy")
        remaining = uid(f"{level}_remaining")
        overflow = uid(f"{level}_past_end")
        cursor = f"{level}Start_{metric_key}"
        end = f"{level}End_{metric_key}"
        next_date = uid(f"{level}_advance")
        limit = variable_ref(ceiling)
        return [
            act_set_variable(cursor, variable_ref(origin)),
            action("is.workflow.actions.repeat.count", {
                "GroupingIdentifier": group, "WFControlFlowMode": 0, "WFRepeatCount": times,
            }),
            act_if_gt(healthy, variable_ref(failed_var), "0"),
            act_nothing(),
            act_otherwise(healthy),
            act_if_date_before(remaining, variable_ref(cursor), limit),
            act_adjust_date(next_date, "Add", variable_ref(cursor), minutes, "min"),
            act_set_variable(end, action_output_ref(next_date, "Adjusted Date")),
            act_if_date_before(overflow, limit, variable_ref(end)),
            act_set_variable(end, limit),
            act_end_if(overflow),
            *on_batch(cursor, end),
            act_set_variable(cursor, variable_ref(end)),
            act_end_if(remaining),
            act_end_if(healthy),
            # Repeat Results must not carry Health Samples from the window.
            act_nothing(),
            action("is.workflow.actions.repeat.count", {
                "GroupingIdentifier": group, "WFControlFlowMode": 2,
            }),
        ]

    def read_minute(start: str, end: str):
        actions, samples, count = query("Minute", start, end)
        overflow = uid("minute_at_limit")
        return [
            *actions,
            act_if_gt(overflow, count, str(WATCH_SAMPLE_LIMIT - 1)),
            *mark_incomplete("minute", "一分钟查询达到 80 条上限", (start, end)),
            act_otherwise(overflow),
            *read_columns("Minute", samples, count, window=(start, end)),
            act_end_if(overflow),
        ]

    def read_hour(start: str, end: str):
        actions, samples, count = query("Hour", start, end)
        overflow = uid("hour_at_limit")
        return [
            *actions,
            act_if_gt(overflow, count, str(WATCH_SAMPLE_LIMIT - 1)),
            *repeat_windows("Minute", start, end, 1, 60, read_minute),
            act_otherwise(overflow),
            *read_columns("Hour", samples, count, window=(start, end)),
            act_end_if(overflow),
        ]

    def mark_collected(level: str, count):
        present = uid(f"{level}_collected")
        increment = uid(f"{level}_increment")
        return [
            act_if_gt(present, count, "0"),
            act_math_add(increment, variable_ref("CollectedBlocks"), "1"),
            act_set_variable("CollectedBlocks", action_output_ref(increment, "Calculation Result")),
            act_end_if(present),
        ]

    actions, samples, count = query("Day", start_var, end_var)
    if group_by:
        return [*defaults, *actions, *read_columns("Day", samples, count), *mark_collected("Day", count)]

    full_mode = uid("full_mode")
    full, full_samples, full_count = query("Full", start_var, end_var, limited=False)
    overflow = uid("day_at_limit")
    failed = uid("batch_failed")
    ready = uid("batch_ready")
    actions = [
        *defaults,
        act_if_text_equals(full_mode, variable_ref("WatchReadMode"), "完整"),
        *full,
        *read_columns("Full", full_samples, full_count),
        *mark_collected("Full", full_count),
        act_otherwise(full_mode),
        *actions,
        act_if_gt(overflow, count, str(WATCH_SAMPLE_LIMIT - 1)),
        act_set_variable(failed_var, variable_ref("WatchFlagOff")),
        # The cursor is clipped before invoking a query with one date filter.
        *repeat_windows("Hour", start_var, end_var, 60, 32 if include_end else 26, read_hour),
        act_if_gt(failed, variable_ref(failed_var), "0"),
        act_append_variable("WatchReadErrors", variable_ref(error_var)),
        act_otherwise(failed),
        act_if_has_value(ready, variable_ref(f"Batch_S_{metric_key}")),
    ]
    for prefix, _ in columns:
        combined = uid(f"batch_{prefix}_text")
        actions.extend([
            act_combine_text(combined, variable_ref(f"Batch_{prefix}_{metric_key}")),
            act_set_variable(f"{prefix}_{metric_key}", action_output_ref(combined, "Combined Text")),
        ])
    actions.extend([
        *mark_collected("Batch", count),
        act_otherwise(ready),
        *mark_incomplete("batch_empty", "缩小时间窗后未返回样本"),
        act_append_variable("WatchReadErrors", variable_ref(error_var)),
        act_end_if(ready),
        act_end_if(failed),
        act_otherwise(overflow),
        *read_columns("Day", samples, count),
        *mark_collected("Day", count),
        act_end_if(overflow),
        act_end_if(full_mode),
    ])
    return actions


def build_watch_yesterday_to_bot() -> dict[str, Any]:
    s = "watch-yesterday-to-bot"
    u_url = make_uuid(s, "url")
    u_tok = make_uuid(s, "tok")
    u_src = make_uuid(s, "watch_src")
    u_mode = make_uuid(s, "watch_read_mode")
    u_url_clean = make_uuid(s, "url_clean")
    u_tok_clean = make_uuid(s, "tok_clean")
    u_src_clean = make_uuid(s, "src_clean")

    u_now = make_uuid(s, "now")
    u_collected = make_uuid(s, "collected_at")
    u_tz = make_uuid(s, "tz")
    g_ext = make_uuid(s, "if_ext_date")
    u_ext_clean = make_uuid(s, "ext_date_clean")
    u_yest = make_uuid(s, "yesterday")
    u_yest_fmt = make_uuid(s, "yesterday_fmt")
    u_day_start = make_uuid(s, "day_start")
    u_day_end = make_uuid(s, "day_end")
    u_sleep_start = make_uuid(s, "sleep_start")
    u_sleep_end = make_uuid(s, "sleep_end")
    u_zero = make_uuid(s, "zero_blocks")
    g_any = make_uuid(s, "if_any_blocks")
    u_post = make_uuid(s, "http_post")
    u_resp_dict = make_uuid(s, "resp_dict")
    u_resp_ok = make_uuid(s, "resp_ok")
    g_ok = make_uuid(s, "if_resp_ok")

    r_url = action_output_ref(u_url_clean, "Updated Text")
    r_tok = action_output_ref(u_tok_clean, "Updated Text")
    r_src = action_output_ref(u_src_clean, "Updated Text")
    r_now = action_output_ref(u_now, "Date")
    r_collected = action_output_ref(u_collected, "Formatted Date")
    r_tz = action_output_ref(u_tz, "Formatted Date")
    r_ext = {"Type": "ExtensionInput"}
    r_post = action_output_ref(u_post, "Contents of URL")

    metric_blocks: list[dict[str, Any]] = []
    raw_metric_items: list[dict[str, Any]] = []
    for key, sample_type in WATCH_QUANTITY_METRICS:
        is_grouped = key in WATCH_GROUPED_HOURLY_METRICS
        metric_blocks.extend(build_watch_metric_block(
            s,
            key,
            sample_type,
            start_var="DayStart",
            end_var="DayEnd",
            include_end=False,
            include_unit=True,
            group_by="Hour" if is_grouped else None,
        ))
        raw_fields = [
            dict_text_item("starts", [variable_ref(f"S_{key}")]),
            dict_text_item("values", [variable_ref(f"V_{key}")]),
            dict_text_item("units", [variable_ref(f"U_{key}")]),
            dict_text_item("sources", [variable_ref(f"Src_{key}")]),
        ]
        if is_grouped:
            raw_fields.append(dict_text_item("grouped", ["hour"]))
        raw_metric_items.append(dict_obj_item(key, raw_fields))

    sleep_block = build_watch_metric_block(
        s,
        "sleep",
        WATCH_SLEEP_SAMPLE_TYPE,
        start_var="SleepStart",
        end_var="SleepEnd",
        include_end=True,
        include_unit=False,
        group_by=None,
    )
    raw_sleep_item = dict_obj_item("rawSleep", [
        dict_text_item("starts", [variable_ref("S_sleep")]),
        dict_text_item("ends", [variable_ref("E_sleep")]),
        dict_text_item("values", [variable_ref("V_sleep")]),
        dict_text_item("sources", [variable_ref("Src_sleep")]),
    ])

    actions: list[dict[str, Any]] = [
        # The first text actions supply the import questions.
        act_comment(
            "上传昨日 Apple Watch 健康 v1.1.3\n"
            "• 每天 12:00 自动执行：在「快捷指令 → 自动化 → 特定时间 12:00 → 每天 → 立即运行（关闭运行前询问）」中调用本指令。\n"
            "• 默认按批读取。单项无法完整读取时仍会提交其余指标，并提示缺失项。解锁手动运行一次，允许读取健康样本和访问自己的服务器。\n"
            "• 数小时或分钟筛选在设备上不可用时，若已在 iOS 允许共享大量数据，可把顶部第 4 个文本设为「完整」，重跑以补传原始样本。\n"
            f"• 如果 iOS 仍提示「正尝试共享 … 个健康项目」，请轻点「显示」，或前往「{WATCH_SHARING_SETTINGS}」。\n"
            "• 补传任意历史某日：通过「运行快捷指令」传入 yyyy-MM-dd 日期文本即可，不传输入默认上传昨天。"
        ),
        act_text(u_url, "https://你的域名"),
        act_text(u_tok, ""),
        act_text(u_src, "Watch"),
        act_text(u_mode, "分批"),
        act_set_variable("WatchReadMode", action_output_ref(u_mode, "Text")),
        act_text(make_uuid(s, "blank_column"), " "),
        act_set_variable("MissingWatchColumn", action_output_ref(make_uuid(s, "blank_column"), "Text")),
        act_replace_text(
            u_url_clean,
            r"^\s*(?:服务器地址[:：]\s*)?|[/\s]+$",
            "",
            action_output_ref(u_url, "Text"),
        ),
        act_replace_text(
            u_tok_clean,
            r"^\s*(?:个人同步\s*Token[:：]\s*)?|\s+$",
            "",
            action_output_ref(u_tok, "Text"),
        ),
        act_replace_text(
            u_src_clean,
            r"^\s+|\s+$",
            "",
            action_output_ref(u_src, "Text"),
        ),
        act_date_current(u_now),
        act_format_date(u_collected, "yyyy-MM-dd'T'HH:mm:ssZZZZZ", r_now),
        act_format_date(u_tz, "VV", r_now),
        act_if_has_value(g_ext, r_ext),
        act_replace_text(u_ext_clean, r"^\s+|\s+$", "", r_ext),
        act_set_variable("TargetDateStr", action_output_ref(u_ext_clean, "Updated Text")),
        act_otherwise(g_ext),
        act_adjust_date_subtract_days(u_yest, r_now, 1),
        act_format_date(u_yest_fmt, "yyyy-MM-dd", action_output_ref(u_yest, "Adjusted Date")),
        act_set_variable("TargetDateStr", action_output_ref(u_yest_fmt, "Formatted Date")),
        act_end_if(g_ext),
        act_date_specified(u_day_start, [variable_ref("TargetDateStr"), " 00:00:00"]),
        act_set_variable("DayStart", action_output_ref(u_day_start, "Date")),
        act_adjust_date(u_day_end, "Add", variable_ref("DayStart"), 1, "days"),
        act_set_variable("DayEnd", action_output_ref(u_day_end, "Adjusted Date")),
        act_adjust_date(u_sleep_start, "Subtract", variable_ref("DayStart"), 12, "hr"),
        act_set_variable("SleepStart", action_output_ref(u_sleep_start, "Adjusted Date")),
        act_adjust_date(u_sleep_end, "Add", variable_ref("DayStart"), 18, "hr"),
        act_set_variable("SleepEnd", action_output_ref(u_sleep_end, "Adjusted Date")),
        act_number(u_zero, "0"),
        act_set_variable("CollectedBlocks", action_output_ref(u_zero, "Number")),
        act_set_variable("WatchFlagOff", action_output_ref(u_zero, "Number")),
        act_number(make_uuid(s, "read_failed_flag"), "1"),
        act_set_variable("WatchFlagOn", action_output_ref(make_uuid(s, "read_failed_flag"), "Number")),
        *metric_blocks,
        *sleep_block,
        act_if_gt(g_any, variable_ref("CollectedBlocks"), "0"),
        act_http_json(
            u_post,
            "POST",
            [r_url, "/bridge/health/watch-day"],
            r_tok,
            [
                dict_num_item("schemaVersion", "1"),
                dict_text_item("format", ["shortcut-columns"]),
                dict_text_item("date", [variable_ref("TargetDateStr")]),
                dict_text_item("timeZone", [r_tz]),
                dict_text_item("collectedAt", [r_collected]),
                dict_text_item("watchSource", [r_src]),
                dict_obj_item("rawMetrics", raw_metric_items),
                raw_sleep_item,
            ],
        ),
        act_detect_dict(u_resp_dict, r_post),
        act_dict_value(u_resp_ok, "ok", action_output_ref(u_resp_dict, "Dictionary")),
        act_if_has_value(g_ok, action_output_ref(u_resp_ok, "Dictionary Value")),
        act_if_has_value(make_uuid(s, "if_partial"), variable_ref("WatchReadErrors")),
        act_combine_text(make_uuid(s, "read_errors"), variable_ref("WatchReadErrors")),
        act_notify(
            make_uuid(s, "notify_partial"), "Apple Watch 其余指标已提交",
            [variable_ref("TargetDateStr"), " · 本次缺失\n",
             action_output_ref(make_uuid(s, "read_errors"), "Combined Text")],
        ),
        act_end_if(make_uuid(s, "if_partial")),
        act_otherwise(g_ok),
        act_notify(
            make_uuid(s, "notify_err"),
            "⚠️ Apple Watch 昨日数据上传失败",
            ["目标日期：", variable_ref("TargetDateStr"), " · 请核对服务器地址与网络后重试。"],
        ),
        act_end_if(g_ok),
        act_otherwise(g_any),
        act_notify(
            make_uuid(s, "notify_empty"),
            "⚠️ 未读取到昨日 Apple Watch 健康数据",
            ["目标日期：", variable_ref("TargetDateStr"), "。若 12:00 定时运行时手机锁屏，Apple 健康可能受隐私保护限制，解锁后点一次本指令即可补传。"],
        ),
        act_end_if(g_any),
    ]
    return wrap_workflow(
        "上传昨日AppleWatch健康",
        59822,
        1440408063,
        actions,
        url_action_index=1,
        url_question=f"第一步：粘贴 QQ 发给你的 HTTPS 地址。如果 iOS 拦截批量健康样本，请打开「{WATCH_SHARING_SETTINGS}」。",
        token_action_index=2,
        extra_import_questions=[
            {
                "ActionIndex": 3,
                "Category": "Parameter",
                "DefaultValue": "Watch",
                "ParameterKey": "WFTextActionText",
                "Text": "第三步（可选）：Apple Watch 来源关键词（默认 Watch 即可匹配 Apple Watch；如手表改过名字请填对应关键词）",
            },
            {
                "ActionIndex": 4,
                "Category": "Parameter",
                "DefaultValue": "分批",
                "ParameterKey": "WFTextActionText",
                "Text": "第四步（可选）：保留「分批」。只有在 iPhone 已允许共享大量数据、需要整天明细时，才填「完整」。",
            },
        ],
        has_shortcut_input=True,
        input_classes=["WFStringContentItem"],
    )


ONE_WAY_SHORTCUTS = {
    "health-meals-bot-to-apple.shortcut": build_meals_bot_to_apple,
    "health-quick-log-meal.shortcut": build_quick_log_meal,
    "health-import-unsynced-to-apple.shortcut": build_import_unsynced_to_apple,
}
WATCH_UPLOAD_SHORTCUTS = {
    "health-watch-yesterday-to-bot.shortcut": build_watch_yesterday_to_bot,
}
SHORTCUTS = {
    **ONE_WAY_SHORTCUTS,
    **WATCH_UPLOAD_SHORTCUTS,
}


def validate_workflow(workflow: dict[str, Any], *, allow_health_read: bool = False) -> None:
    """Validate the generated data flow without running any Health actions."""
    actions = workflow["WFWorkflowActions"]
    output_ids = {
        a["WFWorkflowActionParameters"]["UUID"]
        for a in actions if a["WFWorkflowActionParameters"].get("UUID")
    }
    groups: list[str] = []
    for index, item in enumerate(actions, 1):
        params = item["WFWorkflowActionParameters"]
        group = params.get("GroupingIdentifier")
        if group:
            mode = params.get("WFControlFlowMode")
            if mode == 0:
                groups.append(group)
            elif not groups or groups[-1] != group:
                raise ValueError(f"Action {index}: unbalanced control flow")
            elif mode == 2:
                groups.pop()
        ident = item["WFWorkflowActionIdentifier"]
        if ident == "is.workflow.actions.filter.health.quantity":
            if not allow_health_read:
                raise ValueError(f"Action {index}: Apple Health read actions are disabled in one-way VPS -> Apple Health shortcuts")
            if "WFContentItemInputParameter" in params:
                raise ValueError(f"Action {index}: Find Health Samples must query All Health Samples, not chain input")
            templates = params.get("WFContentItemFilter", {}).get("Value", {}).get("WFActionParameterFilterTemplates", [])
            if not isinstance(templates, list) or not templates:
                raise ValueError(f"Action {index}: Find Health Samples missing filter templates")
            type_row = next((t for t in templates if t.get("Property") == "Type"), None)
            sample_type = type_row.get("Values", {}).get("Enumeration", {}).get("Value") if isinstance(type_row, dict) else None
            if sample_type not in WATCH_FIND_SAMPLE_TYPES:
                raise ValueError(f"Action {index}: unsupported Find Health Samples type {sample_type!r}")
            metric_key = dict((label, key) for key, label in WATCH_QUANTITY_METRICS).get(sample_type, "sleep")
            expected_window = ("SleepStart", "SleepEnd") if metric_key == "sleep" else ("DayStart", "DayEnd")
            valid_windows = [expected_window]
            if sample_type not in WATCH_GROUPED_HOURLY_SAMPLE_TYPES:
                valid_windows.extend((f"{chunk}Start_{metric_key}", f"{chunk}End_{metric_key}")
                                     for chunk in ("Hour", "Minute"))
            date_rows = [t for t in templates if t.get("Property") == "Start Date"]
            windows = [
                tuple(t.get("Values", {}).get(field, {}).get("Value", {}).get("VariableName")
                      for field in ("Date", "AnotherDate"))
                for t in date_rows
            ]
            if len(windows) != 1 or windows[0] not in valid_windows or any(
                t.get("Operator") != 1003 or any(
                    t.get("Values", {}).get(field, {}).get("WFSerializationType") != "WFTextTokenAttachment"
                    or t["Values"][field]["Value"].get("Type") != "Variable"
                    for field in ("Date", "AnotherDate")
                ) for t in date_rows
            ):
                raise ValueError(f"Action {index}: invalid Find Health Samples date window")
            is_full = params.get("UUID") == make_uuid(f"watch-yesterday-to-bot:{metric_key}", "Full_find")
            if sample_type not in WATCH_GROUPED_HOURLY_SAMPLE_TYPES and not is_full and (
                params.get("WFContentItemLimitEnabled") is not True
                or params.get("WFContentItemLimitNumber") != WATCH_SAMPLE_LIMIT
            ):
                raise ValueError(f"Action {index}: raw Find Health Samples must use the batch limit")
            if is_full and windows[0] != expected_window:
                raise ValueError(f"Action {index}: full detail Find Health Samples must use the original window")
            if "WFHKSampleFilteringGroupBy" in params:
                if params.get("WFHKSampleFilteringGroupBy") != "Hour" or params.get("WFHKSampleFilteringFillMissing") is not False:
                    raise ValueError(f"Action {index}: grouped Find Health Samples must use GroupBy='Hour' and FillMissing=False")
                if sample_type not in WATCH_GROUPED_HOURLY_SAMPLE_TYPES:
                    raise ValueError(f"Action {index}: non-additive sample type {sample_type!r} cannot use Hour grouping")
            continue
        if ident == "is.workflow.actions.adjustdate":
            duration = params.get("WFDuration")
            if isinstance(duration, dict):
                dur_unit = duration.get("Value", {}).get("Unit")
                if dur_unit not in ADJUST_DATE_UNITS:
                    raise ValueError(f"Action {index}: invalid Adjust Date duration unit {dur_unit!r}")
            continue
        if ident == "is.workflow.actions.properties.health.quantity":
            if not allow_health_read:
                raise ValueError(f"Action {index}: Health detail read actions are disabled in one-way shortcuts")
            prop = params.get("WFContentItemPropertyName")
            if prop not in WATCH_DETAIL_PROPERTIES:
                raise ValueError(f"Action {index}: unsupported Health detail property {prop!r}")
            continue
        if allow_health_read and ident in {"is.workflow.actions.ask", "is.workflow.actions.choosefrommenu", "is.workflow.actions.previewdocument"}:
            raise ValueError(f"Action {index}: automated daily 12:00 shortcut must not contain interactive prompt {ident!r}")
        if ident == "is.workflow.actions.downloadurl":
            url_str = params.get("WFURL", {}).get("Value", {}).get("string", "")
            if "/bridge/health/sync" in url_str:
                raise ValueError(f"Action {index}: legacy /bridge/health/sync endpoint is disabled")
            if not allow_health_read and "/bridge/health/watch-day" in url_str:
                raise ValueError(f"Action {index}: one-way shortcuts must not post to /bridge/health/watch-day")
            continue
        if ident == "is.workflow.actions.conditional" and params.get("WFControlFlowMode") == 0 and params.get("WFCondition") == 2:
            var_ref = params.get("WFInput", {}).get("Variable", {}).get("Value", {})
            if isinstance(var_ref, dict) and (
                (var_ref.get("Type") == "ActionOutput" and var_ref.get("OutputName") == "Dictionary Value")
                or var_ref.get("Type") == "Variable"
            ):
                aggs = var_ref.get("Aggrandizements")
                if not isinstance(aggs, list) or not any(
                    isinstance(agg, dict) and agg.get("CoercionItemClass") == "WFNumberContentItem"
                    for agg in aggs
                ):
                    raise ValueError(f"Action {index}: numeric comparison on Dictionary Value / Variable must coerce to WFNumberContentItem")
            continue
        if ident != "is.workflow.actions.health.quantity.log":
            continue
        sample_type = params.get("WFQuantitySampleType")
        if sample_type not in HEALTH_LOG_UNITS:
            raise ValueError(f"Action {index}: unsupported Health picker type {sample_type!r}")
        quantity = params.get("WFQuantitySampleQuantity", {})
        value = quantity.get("Value", {})
        if quantity.get("WFSerializationType") != "WFQuantityFieldValue" or value.get("Unit") != HEALTH_LOG_UNITS[sample_type]:
            raise ValueError(f"Action {index}: invalid Health quantity unit")
        magnitude = value.get("Magnitude")
        if not isinstance(magnitude, dict) or magnitude.get("Type") not in {"ActionOutput", "Variable"} or "WFSerializationType" in magnitude:
            raise ValueError(f"Action {index}: Health magnitude must be a raw variable attachment")
        date = params.get("WFQuantitySampleDate", {})
        date_value = date.get("Value", {})
        if date.get("WFSerializationType") != "WFTextTokenString" or not isinstance(date_value, dict):
            raise ValueError(f"Action {index}: Health sample date must be a token string")
        if date_value.get("string") != OBJ_REPLACEMENT or set(date_value.get("attachmentsByRange", {})) != {"{0, 1}"}:
            raise ValueError(f"Action {index}: missing Health sample date reference")
        date_ref = date_value["attachmentsByRange"]["{0, 1}"]
        if not isinstance(date_ref, dict) or date_ref.get("Type") not in {"ActionOutput", "Variable", "CurrentDate"}:
            raise ValueError(f"Action {index}: invalid Health sample date reference")
    if groups:
        raise ValueError("Unclosed control flow")

    def check_refs(value: Any) -> None:
        if isinstance(value, dict):
            if value.get("Type") == "ActionOutput" and value.get("OutputUUID") not in output_ids:
                raise ValueError("Dangling action output reference")
            for child in value.values():
                check_refs(child)
        elif isinstance(value, list):
            for child in value:
                check_refs(child)

    check_refs(workflow)


def read_signed_workflow(path: Path) -> dict[str, Any]:
    """Verify an Apple Archive signature and read its workflow in memory only."""
    archive = path.read_bytes()
    if archive[:4] != b"AEA1":
        raise ValueError("Expected an Apple-signed shortcut")
    header_size = int.from_bytes(archive[8:12], "little")
    metadata = plistlib.loads(archive[12:12 + header_size])
    certificate = metadata["SigningCertificateChain"][0]
    public_pem = subprocess.run(
        ["/usr/bin/openssl", "x509", "-inform", "DER", "-pubkey", "-noout"],
        input=certificate, capture_output=True, check=True,
    ).stdout
    public_der = subprocess.run(
        ["/usr/bin/openssl", "pkey", "-pubin", "-outform", "DER"],
        input=public_pem, capture_output=True, check=True,
    ).stdout
    if len(public_der) != 91 or public_der[-65] != 4:
        raise ValueError("Unexpected Apple shortcut signing key format")
    public_key = "base64:" + base64.b64encode(public_der[-65:]).decode("ascii")
    payload = subprocess.run(
        ["/usr/bin/aea", "decrypt", "-sign-pub-value", public_key],
        input=archive, capture_output=True, check=True,
    ).stdout
    # shortcuts sign wraps one binary plist in an Apple Archive. No extraction
    # to disk, importing, executing, or access to the user's Health store occurs.
    start = payload.find(b"bplist00")
    if start < 0:
        raise ValueError("Signed shortcut has no workflow payload")
    return plistlib.loads(payload[start:])


def verify_signed_workflow(
    workflow: dict[str, Any],
    signed_workflow: dict[str, Any],
    *,
    allow_health_read: bool = False,
) -> None:
    """Allow only known signer metadata changes; preserve all functional fields."""
    validate_workflow(signed_workflow, allow_health_read=allow_health_read)
    added_keys = signed_workflow.keys() - workflow.keys()
    if added_keys - {"WFQuickActionSurfaces"}:
        raise ValueError(f"Signed shortcut added unexpected fields: {sorted(added_keys)}")
    for key, value in workflow.items():
        if key in {"WFWorkflowName", "WFWorkflowClientVersion"}:
            continue
        if key not in signed_workflow or signed_workflow[key] != value:
            raise ValueError(f"Signed shortcut changed {key}")


def build_all(output_dir: Path, xml_dir: Path | None = None, sign: bool = True) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    if xml_dir:
        xml_dir.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="qqbot-shortcuts-") as tmp:
        tmp_path = Path(tmp)
        for filename, builder in SHORTCUTS.items():
            allow_read = filename in WATCH_UPLOAD_SHORTCUTS
            workflow = builder()
            validate_workflow(workflow, allow_health_read=allow_read)
            xml_path = (xml_dir / f"{filename}.xml") if xml_dir else (tmp_path / f"{filename}.xml")
            bplist_path = tmp_path / f"unsigned-{filename}"
            out_path = output_dir / filename

            with open(xml_path, "wb") as fh:
                plistlib.dump(workflow, fh, fmt=plistlib.FMT_XML, sort_keys=False)

            subprocess.run(["plutil", "-lint", str(xml_path)], check=True)
            with open(bplist_path, "wb") as fh:
                plistlib.dump(workflow, fh, fmt=plistlib.FMT_BINARY, sort_keys=False)

            if sign:
                subprocess.run(
                    ["/usr/bin/shortcuts", "sign", "--mode", "anyone", "--input", str(bplist_path), "--output", str(out_path)],
                    check=True,
                )
                signed_workflow = read_signed_workflow(out_path)
                # Apple's signer removes the name (the import filename becomes
                # the name), updates ClientVersion, and adds QuickActionSurfaces.
                verify_signed_workflow(workflow, signed_workflow, allow_health_read=allow_read)
            else:
                shutil.copy2(bplist_path, out_path)
            os.chmod(out_path, 0o644)
            print(f"Built {out_path} ({out_path.stat().st_size} bytes, signed={sign})")


def main() -> int:
    parser = argparse.ArgumentParser(description="Build and sign Apple Health Shortcuts")
    parser.add_argument("--out-dir", type=Path, default=OUTPUT_DIR)
    parser.add_argument("--xml-dir", type=Path, default=None, help="Optional directory to also dump XML plists for inspection")
    parser.add_argument("--unsigned", action="store_true", help="Skip Apple shortcuts signing (non-macOS dev only)")
    args = parser.parse_args()

    if not args.unsigned and sys.platform != "darwin":
        raise SystemExit("Apple .shortcut signing requires macOS (/usr/bin/shortcuts).")
    build_all(args.out_dir, xml_dir=args.xml_dir, sign=not args.unsigned)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
