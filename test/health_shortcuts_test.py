import copy
import pathlib
import plistlib
import runpy
import tempfile
import unittest


GEN = runpy.run_path(str(pathlib.Path(__file__).resolve().parents[1] / "scripts/build-health-shortcuts.py"))
LOG = "is.workflow.actions.health.quantity.log"


class HealthShortcutTests(unittest.TestCase):
    def health_actions(self, workflow):
        return [a["WFWorkflowActionParameters"] for a in workflow["WFWorkflowActions"]
                if a["WFWorkflowActionIdentifier"] == LOG]

    def test_all_workflows_have_valid_references_and_control_flow(self):
        for filename, builder in GEN["SHORTCUTS"].items():
            allow_read = filename in GEN["WATCH_UPLOAD_SHORTCUTS"]
            with self.subTest(filename=filename):
                workflow = builder()
                GEN["validate_workflow"](workflow, allow_health_read=allow_read)
                restored = plistlib.loads(plistlib.dumps(workflow, fmt=plistlib.FMT_BINARY))
                GEN["validate_workflow"](restored, allow_health_read=allow_read)

    def test_writeback_and_history_use_the_same_six_metrics_and_original_date(self):
        builders = [
            GEN["build_meals_bot_to_apple"],
            GEN["build_import_unsynced_to_apple"],
        ]
        for builder in builders:
            with self.subTest(builder=builder.__name__):
                workflow = builder()
                samples = self.health_actions(workflow)
                self.assertEqual([p["WFQuantitySampleType"] for p in samples],
                                 ["Dietary Calories", "Protein", "Carbohydrates", "Total Fat", "Weight", "Body Fat Percentage"])
                self.assertEqual([p["WFQuantitySampleQuantity"]["Value"]["Unit"] for p in samples],
                                 ["kcal", "g", "g", "g", "kg", "%"])
                for p in samples:
                    # A quantity's embedded variable is raw, unlike a WFInput.
                    magnitude = p["WFQuantitySampleQuantity"]["Value"]["Magnitude"]
                    self.assertEqual(magnitude["Type"], "ActionOutput")
                    self.assertNotIn("WFSerializationType", magnitude)
                    date = p["WFQuantitySampleDate"]
                    self.assertEqual(date["WFSerializationType"], "WFTextTokenString")
                    self.assertEqual(date["Value"], {
                        "string": "\uFFFC",
                        "attachmentsByRange": {"{0, 1}": {"Type": "Variable", "VariableName": "SampleDate"}},
                    })
                actions = workflow["WFWorkflowActions"]
                date_reads = [a for a in actions if a["WFWorkflowActionParameters"].get("WFDictionaryKey") == "loggedAtIso"]
                self.assertEqual(len(date_reads), 1)
                date_assignments = [a for a in actions if a["WFWorkflowActionParameters"].get("WFVariableName") == "SampleDate"]
                self.assertEqual(len(date_assignments), 2, "original date and missing-date fallback must both assign SampleDate")

    def test_quick_log_uses_fixed_quantity_encoding_too(self):
        samples = self.health_actions(GEN["build_quick_log_meal"]())
        self.assertEqual(len(samples), 4)
        self.assertEqual(samples[0]["WFQuantitySampleType"], "Dietary Calories")
        for sample in samples:
            self.assertEqual(sample["WFQuantitySampleQuantity"]["Value"]["Magnitude"]["Type"], "ActionOutput")

    def test_shortcuts_are_strictly_one_way_vps_to_apple_health(self):
        self.assertEqual(
            set(GEN["ONE_WAY_SHORTCUTS"]),
            {
                "health-meals-bot-to-apple.shortcut",
                "health-quick-log-meal.shortcut",
                "health-import-unsynced-to-apple.shortcut",
            },
        )
        self.assertEqual(
            set(GEN["WATCH_UPLOAD_SHORTCUTS"]),
            {"health-watch-yesterday-to-bot.shortcut"},
        )
        self.assertNotIn("health-sync-apple-to-bot.shortcut", GEN["SHORTCUTS"])
        for filename, builder in GEN["ONE_WAY_SHORTCUTS"].items():
            with self.subTest(filename=filename):
                actions = builder()["WFWorkflowActions"]
                self.assertFalse(
                    any(a["WFWorkflowActionIdentifier"] == "is.workflow.actions.filter.health.quantity" for a in actions),
                    "one-way shortcuts must not read Apple Health samples",
                )
                urls = [
                    a["WFWorkflowActionParameters"]["WFURL"]["Value"]["string"]
                    for a in actions
                    if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.downloadurl"
                ]
                self.assertFalse(
                    any("/bridge/health/sync" in u or "/bridge/health/watch-day" in u for u in urls),
                    "one-way shortcuts must not upload Apple Health data",
                )
        meals_requests = [
            (p["WFHTTPMethod"], p["WFURL"]["Value"]["string"])
            for a in GEN["build_meals_bot_to_apple"]()["WFWorkflowActions"]
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.downloadurl"
            for p in [a["WFWorkflowActionParameters"]]
        ]
        self.assertEqual(meals_requests, [
            ("GET", "\uFFFC/bridge/health/pending?limit=50"),
            ("POST", "\uFFFC/bridge/health/ack"),
        ])

    def test_watch_yesterday_shortcut_limits_raw_queries_and_posts_one_daily_packet(self):
        workflow = GEN["build_watch_yesterday_to_bot"]()
        GEN["validate_workflow"](workflow, allow_health_read=True)
        actions = workflow["WFWorkflowActions"]
        # Repeat time windows, never individual samples.
        self.assertFalse(any(a["WFWorkflowActionIdentifier"] == "is.workflow.actions.repeat.each" for a in actions))
        self.assertFalse(any(a["WFWorkflowActionIdentifier"] in {
            "is.workflow.actions.ask",
            "is.workflow.actions.choosefrommenu",
            "is.workflow.actions.previewdocument",
        } for a in actions))
        finds = [a["WFWorkflowActionParameters"] for a in actions if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.filter.health.quantity"]
        queried_types = [
            next(t["Values"]["Enumeration"]["Value"] for t in p["WFContentItemFilter"]["Value"]["WFActionParameterFilterTemplates"] if t["Property"] == "Type")
            for p in finds
        ]
        self.assertEqual(set(queried_types), GEN["WATCH_FIND_SAMPLE_TYPES"])
        self.assertIn("Active Calories", queried_types)
        self.assertIn("Resting Calories", queried_types)
        self.assertNotIn("Active Energy", queried_types)
        self.assertNotIn("Resting Energy", queried_types)

        # The iOS reader receives exactly one primary Start Date condition.
        for params, sample_type in zip(finds, queried_types):
            templates = params["WFContentItemFilter"]["Value"]["WFActionParameterFilterTemplates"]
            date_rows = [t for t in templates if t["Property"] == "Start Date"]
            self.assertEqual(len(date_rows), 1)
            date_row = date_rows[0]
            self.assertEqual(date_row["Operator"], 1003)
            metric = {label: key for key, label in GEN["WATCH_QUANTITY_METRICS"]}.get(sample_type, "sleep")
            original_window = ("SleepStart", "SleepEnd") if metric == "sleep" else ("DayStart", "DayEnd")
            window = tuple(date_row["Values"][key]["Value"]["VariableName"] for key in ("Date", "AnotherDate"))
            if sample_type in GEN["WATCH_GROUPED_HOURLY_SAMPLE_TYPES"]:
                self.assertEqual(queried_types.count(sample_type), 1)
                self.assertEqual(window, original_window)
                self.assertEqual(params.get("WFHKSampleFilteringGroupBy"), "Hour")
                self.assertIs(params.get("WFHKSampleFilteringFillMissing"), False)
                self.assertNotIn("WFContentItemLimitEnabled", params)
            else:
                self.assertEqual(queried_types.count(sample_type), 4)
                self.assertNotIn("WFHKSampleFilteringGroupBy", params)
                if params.get("WFContentItemLimitEnabled"):
                    self.assertLess(params["WFContentItemLimitNumber"], 100)
                    self.assertIn(window, (original_window, (f"HourStart_{metric}", f"HourEnd_{metric}"),
                                           (f"MinuteStart_{metric}", f"MinuteEnd_{metric}")))
                else:
                    self.assertEqual(window, original_window)
                    i = next(i for i, item in enumerate(actions) if item["WFWorkflowActionParameters"] is params)
                    condition = actions[i - 2]["WFWorkflowActionParameters"]
                    self.assertEqual(condition["WFCondition"], 4)
                    self.assertEqual(condition["WFConditionalActionString"], "完整")
                    self.assertEqual(condition["WFInput"]["Variable"]["Value"]["VariableName"], "WatchReadMode")

        on_limit = str(GEN["WATCH_SAMPLE_LIMIT"] - 1)
        for sample_type in set(queried_types) - GEN["WATCH_GROUPED_HOURLY_SAMPLE_TYPES"]:
            queries = [params for params, label in zip(finds, queried_types)
                       if label == sample_type and params.get("WFContentItemLimitEnabled")]
            self.assertEqual(len(queries), 3)
            for params in queries:
                i = next(i for i, item in enumerate(actions) if item["WFWorkflowActionParameters"] is params)
                count = actions[i + 1]["WFWorkflowActionParameters"]
                self.assertEqual(count["Input"]["Value"]["OutputUUID"], params["UUID"])
                self.assertTrue(any(
                    a["WFWorkflowActionParameters"].get("WFNumberValue") == on_limit
                    and a["WFWorkflowActionParameters"]["WFInput"]["Variable"]["Value"]["OutputUUID"] == count["UUID"]
                    for a in actions
                ), f"{sample_type} must detect truncated query results")
        hour_repeats = [a["WFWorkflowActionParameters"].get("WFRepeatCount") for a in actions
                        if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.repeat.count"]
        self.assertEqual(set(hour_repeats), {None, 26, 32, 60})
        for a in actions:
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.appendvariable":
                params = a["WFWorkflowActionParameters"]
                value = params["WFInput"]["Value"]
                if params["WFVariableName"] == "WatchReadErrors":
                    self.assertTrue(value["VariableName"].startswith("ReadError_"))
                else:
                    self.assertTrue(params["WFVariableName"].startswith("Batch_"))
                    self.assertEqual(value["OutputName"], "Combined Text")

        # Only Sleep extracts End Date; quantity metrics omit redundant End Date formatting
        end_date_props = [
            a for a in actions
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.properties.health.quantity"
            and a["WFWorkflowActionParameters"].get("WFContentItemPropertyName") == "End Date"
        ]
        self.assertEqual(len(end_date_props), 4)

        requests = [
            (p["WFHTTPMethod"], p["WFURL"]["Value"]["string"])
            for a in actions
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.downloadurl"
            for p in [a["WFWorkflowActionParameters"]]
        ]
        self.assertEqual(requests, [("POST", "\uFFFC/bridge/health/watch-day")])
        self.assertEqual(len(workflow["WFWorkflowImportQuestions"]), 4)
        url_question = workflow["WFWorkflowImportQuestions"][0]
        self.assertEqual(url_question["ActionIndex"], 1)
        self.assertIn("允许共享大量数据", url_question["Text"])
        self.assertIn("HTTPS", url_question["Text"])
        mode = workflow["WFWorkflowImportQuestions"][3]
        self.assertEqual((mode["ActionIndex"], mode["DefaultValue"]), (4, "分批"))

        self.assertFalse(any(a["WFWorkflowActionIdentifier"] == "is.workflow.actions.exit" for a in actions))
        reports = [a["WFWorkflowActionParameters"] for a in actions
                   if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.appendvariable"
                   and a["WFWorkflowActionParameters"]["WFVariableName"] == "WatchReadErrors"]
        self.assertEqual(len(reports), 16)

        duplicate_window = copy.deepcopy(workflow)
        duplicate_find = next(a["WFWorkflowActionParameters"] for a in duplicate_window["WFWorkflowActions"]
                              if a["WFWorkflowActionParameters"].get("WFContentItemLimitEnabled"))
        templates = duplicate_find["WFContentItemFilter"]["Value"]["WFActionParameterFilterTemplates"]
        templates.append(copy.deepcopy(templates[-1]))
        with self.assertRaisesRegex(ValueError, "date window"):
            GEN["validate_workflow"](duplicate_window, allow_health_read=True)
        # Validator must reject interactive prompts, wrong sample labels, wrong Adjust Date units, and non-additive grouping
        broken = copy.deepcopy(workflow)
        broken["WFWorkflowActions"].append({"WFWorkflowActionIdentifier": "is.workflow.actions.ask", "WFWorkflowActionParameters": {}})
        with self.assertRaises(ValueError):
            GEN["validate_workflow"](broken, allow_health_read=True)

        bad_label = copy.deepcopy(workflow)
        first_find = next(a for a in bad_label["WFWorkflowActions"] if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.filter.health.quantity")
        first_find["WFWorkflowActionParameters"]["WFContentItemFilter"]["Value"]["WFActionParameterFilterTemplates"][0]["Values"]["Enumeration"]["Value"] = "Active Energy"
        with self.assertRaises(ValueError):
            GEN["validate_workflow"](bad_label, allow_health_read=True)

        no_limit = copy.deepcopy(workflow)
        first_limited_find = next(a["WFWorkflowActionParameters"] for a in no_limit["WFWorkflowActions"]
                                  if a["WFWorkflowActionParameters"].get("WFContentItemLimitEnabled"))
        del first_limited_find["WFContentItemLimitEnabled"]
        with self.assertRaisesRegex(ValueError, "batch limit"):
            GEN["validate_workflow"](no_limit, allow_health_read=True)

        bad_unit = copy.deepcopy(workflow)
        adj = next(a for a in bad_unit["WFWorkflowActions"] if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.adjustdate" and a["WFWorkflowActionParameters"].get("WFDuration", {}).get("Value", {}).get("Unit") == "hr")
        adj["WFWorkflowActionParameters"]["WFDuration"]["Value"]["Unit"] = "hours"
        with self.assertRaises(ValueError):
            GEN["validate_workflow"](bad_unit, allow_health_read=True)

        bad_group = copy.deepcopy(workflow)
        hr_find = next(
            a for a in bad_group["WFWorkflowActions"]
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.filter.health.quantity"
            and a["WFWorkflowActionParameters"]["WFContentItemFilter"]["Value"]["WFActionParameterFilterTemplates"][0]["Values"]["Enumeration"]["Value"] == "Heart Rate"
        )
        hr_find["WFWorkflowActionParameters"]["WFHKSampleFilteringGroupBy"] = "Hour"
        hr_find["WFWorkflowActionParameters"]["WFHKSampleFilteringFillMissing"] = False
        with self.assertRaises(ValueError):
            GEN["validate_workflow"](bad_group, allow_health_read=True)

    def test_validator_rejects_old_broken_magnitude_and_dietary_label(self):
        base = GEN["build_meals_bot_to_apple"]()
        for defect in ["wrapper", "display_name", "unit", "reference", "date_attachment", "date_empty", "missing_number_coercion", "health_read_action", "apple_upload_url", "control_flow"]:
            with self.subTest(defect=defect):
                workflow = copy.deepcopy(base)
                sample = self.health_actions(workflow)[0]
                quantity = sample["WFQuantitySampleQuantity"]["Value"]
                if defect == "wrapper":
                    quantity["Magnitude"] = GEN["token_attachment"](quantity["Magnitude"])
                elif defect == "display_name":
                    sample["WFQuantitySampleType"] = "Dietary Energy"
                elif defect == "unit":
                    quantity["Unit"] = "g"
                elif defect == "reference":
                    quantity["Magnitude"]["OutputUUID"] = "MISSING"
                elif defect == "date_attachment":
                    sample["WFQuantitySampleDate"] = GEN["token_attachment"]({"Type": "Variable", "VariableName": "SampleDate"})
                elif defect == "date_empty":
                    sample["WFQuantitySampleDate"]["Value"]["attachmentsByRange"] = {}
                elif defect == "missing_number_coercion":
                    cond = next(
                        a["WFWorkflowActionParameters"]
                        for a in workflow["WFWorkflowActions"]
                        if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.conditional"
                        and a["WFWorkflowActionParameters"].get("WFCondition") == 2
                        and a["WFWorkflowActionParameters"]["WFInput"]["Variable"]["Value"].get("OutputName") == "Dictionary Value"
                    )
                    cond["WFInput"]["Variable"]["Value"].pop("Aggrandizements", None)
                elif defect == "health_read_action":
                    workflow["WFWorkflowActions"].append({
                        "WFWorkflowActionIdentifier": "is.workflow.actions.filter.health.quantity",
                        "WFWorkflowActionParameters": {},
                    })
                elif defect == "apple_upload_url":
                    req = next(
                        a["WFWorkflowActionParameters"]
                        for a in workflow["WFWorkflowActions"]
                        if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.downloadurl"
                    )
                    req["WFURL"]["Value"]["string"] = "\uFFFC/bridge/health/sync"
                else:
                    workflow["WFWorkflowActions"].pop()
                with self.assertRaises(ValueError):
                    GEN["validate_workflow"](workflow)

    def test_queue_ack_occurs_after_all_writes_and_repeat_end(self):
        actions = GEN["build_meals_bot_to_apple"]()["WFWorkflowActions"]
        logs = [i for i, a in enumerate(actions) if a["WFWorkflowActionIdentifier"] == LOG]
        ack = [i for i, a in enumerate(actions) if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.downloadurl"
               and a["WFWorkflowActionParameters"].get("WFHTTPMethod") == "POST"]
        end = [i for i, a in enumerate(actions) if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.repeat.each"
               and a["WFWorkflowActionParameters"]["WFControlFlowMode"] == 2]
        self.assertEqual(len(ack), 1)
        self.assertLess(max(logs), end[0])
        self.assertLess(end[0], ack[0])

    def test_repeat_only_returns_ids_after_a_health_write_action(self):
        actions = GEN["build_meals_bot_to_apple"]()["WFWorkflowActions"]
        assignments = [(i, a["WFWorkflowActionParameters"]) for i, a in enumerate(actions)
                       if a["WFWorkflowActionParameters"].get("WFVariableName") == "HealthRecordWritten"]
        numbers = {a["WFWorkflowActionParameters"]["UUID"]: a["WFWorkflowActionParameters"]["WFNumberActionNumber"]
                   for a in actions if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.number"}
        self.assertEqual([numbers[p["WFInput"]["Value"]["OutputUUID"]] for _, p in assignments], ["0", *(["1"] * 6)])
        for i, _ in assignments[1:]:
            self.assertEqual(actions[i - 1]["WFWorkflowActionIdentifier"], LOG)
        id_index = next(i for i, a in enumerate(actions)
                        if a["WFWorkflowActionParameters"].get("WFDictionaryKey") == "id")
        guard = actions[id_index - 1]["WFWorkflowActionParameters"]
        self.assertEqual(guard["WFInput"]["Variable"]["Value"]["VariableName"], "HealthRecordWritten")
        self.assertEqual(guard["WFCondition"], 2)
        self.assertEqual(actions[id_index + 2]["WFWorkflowActionIdentifier"], "is.workflow.actions.nothing")

    def test_unsigned_build_round_trips_all_installers(self):
        with tempfile.TemporaryDirectory() as directory:
            output = pathlib.Path(directory)
            GEN["build_all"](output, sign=False)
            self.assertEqual({p.name for p in output.iterdir()}, set(GEN["SHORTCUTS"]))
            for path in output.iterdir():
                allow_read = path.name in GEN["WATCH_UPLOAD_SHORTCUTS"]
                GEN["validate_workflow"](plistlib.loads(path.read_bytes()), allow_health_read=allow_read)

    def test_signed_comparison_allows_only_known_metadata_changes(self):
        workflow = GEN["build_meals_bot_to_apple"]()
        signed = copy.deepcopy(workflow)
        signed.pop("WFWorkflowName")
        signed["WFWorkflowClientVersion"] = "new-signer-version"
        signed["WFQuickActionSurfaces"] = []
        GEN["verify_signed_workflow"](workflow, signed)
        for defect in ["added", "removed", "changed"]:
            with self.subTest(defect=defect):
                broken = copy.deepcopy(signed)
                if defect == "added":
                    broken["UnexpectedField"] = True
                elif defect == "removed":
                    broken.pop("WFWorkflowIcon")
                else:
                    broken["WFWorkflowIcon"] = {}
                with self.assertRaises(ValueError):
                    GEN["verify_signed_workflow"](workflow, broken)

    def test_pending_and_quick_log_check_api_ok_flag(self):
        meals = GEN["build_meals_bot_to_apple"]()["WFWorkflowActions"]
        get_value_keys = [
            a["WFWorkflowActionParameters"].get("WFDictionaryKey")
            for a in meals
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.getvalueforkey"
        ]
        self.assertGreaterEqual(get_value_keys.count("ok"), 2)
        quick = GEN["build_quick_log_meal"]()["WFWorkflowActions"]
        quick_keys = [
            a["WFWorkflowActionParameters"].get("WFDictionaryKey")
            for a in quick
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.getvalueforkey"
        ]
        self.assertIn("ok", quick_keys)

    def test_bundled_signed_shortcuts_match_one_way_builders(self):
        shortcuts_dir = pathlib.Path(__file__).resolve().parents[1] / "src/health-planner/shortcuts"
        self.assertEqual({p.name for p in shortcuts_dir.glob("*.shortcut")}, set(GEN["SHORTCUTS"]))
        if GEN["sys"].platform == "darwin":
            for filename, builder in GEN["SHORTCUTS"].items():
                allow_read = filename in GEN["WATCH_UPLOAD_SHORTCUTS"]
                with self.subTest(filename=filename):
                    signed = GEN["read_signed_workflow"](shortcuts_dir / filename)
                    GEN["verify_signed_workflow"](builder(), signed, allow_health_read=allow_read)


if __name__ == "__main__":
    unittest.main()
