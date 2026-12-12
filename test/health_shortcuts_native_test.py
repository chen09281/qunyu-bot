"""Read generated parameter states with Apple's parser; never run a shortcut."""
import ctypes
import pathlib
import plistlib
import runpy
import sys
import tempfile
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[1]
GEN = runpy.run_path(str(ROOT / "scripts/build-health-shortcuts.py"))
FRAMEWORK = "/System/Library/PrivateFrameworks/ActionKit.framework/ActionKit"


@unittest.skipUnless(sys.platform == "darwin", "requires macOS ActionKit")
class NativeHealthParameterTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            ctypes.CDLL(FRAMEWORK)
        except OSError as error:
            raise unittest.SkipTest("macOS ActionKit unavailable") from error
        cls.objc = ctypes.CDLL("/usr/lib/libobjc.A.dylib")
        cls.pointer = ctypes.c_void_p
        cls.objc.objc_getClass.argtypes = [ctypes.c_char_p]
        cls.objc.objc_getClass.restype = cls.pointer
        cls.objc.sel_registerName.argtypes = [ctypes.c_char_p]
        cls.objc.sel_registerName.restype = cls.pointer
        cls.send_address = ctypes.cast(cls.objc.objc_msgSend, cls.pointer).value
        cls.directory = tempfile.TemporaryDirectory(prefix="qqbot-native-parameter-")

    @classmethod
    def tearDownClass(cls):
        cls.directory.cleanup()

    def send(self, obj, selector, *arguments):
        signature = ctypes.CFUNCTYPE(self.pointer, self.pointer, self.pointer, *([self.pointer] * len(arguments)))
        return signature(self.send_address)(obj, self.objc.sel_registerName(selector.encode()), *arguments)

    def native_string(self, value):
        return self.send(self.objc.objc_getClass(b"NSString"), "stringWithUTF8String:",
                         ctypes.cast(ctypes.c_char_p(value.encode()), self.pointer))

    def native_dictionary(self, value):
        path = pathlib.Path(self.directory.name) / "parameter.plist"
        path.write_bytes(plistlib.dumps(value))
        return self.send(self.objc.objc_getClass(b"NSDictionary"), "dictionaryWithContentsOfFile:", self.native_string(str(path)))

    def description(self, obj):
        description = self.send(obj, "description")
        signature = ctypes.CFUNCTYPE(ctypes.c_char_p, self.pointer, self.pointer)
        return signature(self.send_address)(description, self.objc.sel_registerName(b"UTF8String")).decode()

    def parse(self, representation, parameter_class):
        parameter_type = self.objc.objc_getClass(parameter_class.encode())
        self.assertTrue(parameter_type, parameter_class)
        parameter = self.send(self.send(parameter_type, "alloc"), "initWithDefinition:", self.native_dictionary({"Key": "Test"}))
        state_type = self.send(parameter, "singleStateClass")
        state = self.send(self.send(state_type, "alloc"),
                          "initWithSerializedRepresentation:variableProvider:parameter:",
                          self.native_dictionary(representation), None, parameter)
        return state

    def test_old_health_date_attachment_decodes_to_nil(self):
        for reference in [{"Type": "Variable", "VariableName": "SampleDate"}, {"Type": "CurrentDate"}]:
            with self.subTest(reference=reference):
                self.assertFalse(self.parse(GEN["token_attachment"](reference), "WFDateFieldParameter"))

    def test_all_generated_health_dates_are_native_date_states(self):
        count = 0
        for filename, builder in GEN["SHORTCUTS"].items():
            for action in builder()["WFWorkflowActions"]:
                if action["WFWorkflowActionIdentifier"] != "is.workflow.actions.health.quantity.log":
                    continue
                with self.subTest(filename=filename, uuid=action["WFWorkflowActionParameters"]["UUID"]):
                    date = action["WFWorkflowActionParameters"]["WFQuantitySampleDate"]
                    state = self.parse(date, "WFDateFieldParameter")
                    self.assertTrue(state, "date must survive native deserialization")
                    variables = self.description(self.send(state, "containedVariables"))
                    self.assertNotIn("Unknown Variable", variables)
                    self.assertIn("Variable", variables)
                    self.assertIn("WFTextTokenString", self.description(self.send(state, "serializedRepresentation")))
                    count += 1
        self.assertEqual(count, 16)

    def load_workflow(self, workflow_dict):
        nd = self.native_dictionary(workflow_dict)
        wff_cls = self.objc.objc_getClass(b"WFWorkflowFile")
        wff = ctypes.CFUNCTYPE(self.pointer, self.pointer, self.pointer, self.pointer, self.pointer, ctypes.c_bool)(self.send_address)(
            self.send(wff_cls, "alloc"),
            self.objc.sel_registerName(b"initWithDictionary:name:performMigration:"),
            nd, self.native_string("test"), True
        )
        self.assertTrue(wff)
        err = self.pointer()
        rec = ctypes.CFUNCTYPE(self.pointer, self.pointer, self.pointer, ctypes.POINTER(self.pointer))(self.send_address)(
            wff, self.objc.sel_registerName(b"recordRepresentationWithError:"), ctypes.byref(err)
        )
        self.assertTrue(rec)
        wf_cls = self.objc.objc_getClass(b"WFWorkflow")
        wf = ctypes.CFUNCTYPE(self.pointer, self.pointer, self.pointer, self.pointer, self.pointer, self.pointer, ctypes.POINTER(self.pointer))(self.send_address)(
            self.send(wf_cls, "alloc"),
            self.objc.sel_registerName(b"initWithRecord:reference:storageProvider:error:"),
            rec, None, None, ctypes.byref(err)
        )
        self.assertTrue(wf)
        return wf

    def test_all_numeric_conditionals_resolve_to_number_content_class(self):
        checked = 0
        for filename, builder in GEN["SHORTCUTS"].items():
            wf = self.load_workflow(builder())
            actions = self.send(wf, "actions")
            count = ctypes.CFUNCTYPE(ctypes.c_ulong, self.pointer, self.pointer)(self.send_address)(
                actions, self.objc.sel_registerName(b"count")
            )
            for idx in range(count):
                act = ctypes.CFUNCTYPE(self.pointer, self.pointer, self.pointer, ctypes.c_ulong)(self.send_address)(
                    actions, self.objc.sel_registerName(b"objectAtIndex:"), idx
                )
                ident = self.description(self.send(act, "identifier"))
                if ident != "is.workflow.actions.conditional":
                    continue
                serialized = self.description(self.send(act, "serializedParameters"))
                if "WFCondition = 2;" not in serialized:
                    continue
                with self.subTest(filename=filename, index=idx):
                    cond_state = self.send(act, "parameterStateForKey:", self.native_string("WFConditions"))
                    self.assertTrue(cond_state)
                    variables = self.send(cond_state, "containedVariables")
                    var0 = ctypes.CFUNCTYPE(self.pointer, self.pointer, self.pointer, ctypes.c_ulong)(self.send_address)(
                        variables, self.objc.sel_registerName(b"objectAtIndex:"), 0
                    )
                    subj_cls = self.objc.objc_getClass(b"WFVariableConditionalSubjectState")
                    subj = self.send(self.send(subj_cls, "alloc"), "initWithVariable:", var0)
                    eff_class = self.description(self.send(subj, "effectiveContentClass"))
                    content_type = ctypes.CFUNCTYPE(ctypes.c_long, self.pointer, self.pointer)(self.send_address)(
                        subj, self.objc.sel_registerName(b"contentType")
                    )
                    ops = self.description(self.send(subj, "supportedComparisonOperators"))
                    self.assertEqual(eff_class, "WFNumberContentItem")
                    self.assertEqual(content_type, 3)
                    self.assertIn("\n    2,", ops)
                    checked += 1
        self.assertEqual(checked, 142)

    def test_watch_yesterday_shortcut_has_no_unknown_variables_in_native_workflow(self):
        wf = self.load_workflow(GEN["build_watch_yesterday_to_bot"]())
        actions = self.send(wf, "actions")
        action_count = ctypes.CFUNCTYPE(ctypes.c_ulong, self.pointer, self.pointer)(self.send_address)(
            actions, self.objc.sel_registerName(b"count")
        )
        self.assertGreater(action_count, 300)
        for idx in range(action_count):
            act = ctypes.CFUNCTYPE(self.pointer, self.pointer, self.pointer, ctypes.c_ulong)(self.send_address)(
                actions, self.objc.sel_registerName(b"objectAtIndex:"), idx
            )
            params = self.send(act, "parameters")
            param_count = ctypes.CFUNCTYPE(ctypes.c_ulong, self.pointer, self.pointer)(self.send_address)(
                params, self.objc.sel_registerName(b"count")
            )
            for j in range(param_count):
                pm = ctypes.CFUNCTYPE(self.pointer, self.pointer, self.pointer, ctypes.c_ulong)(self.send_address)(
                    params, self.objc.sel_registerName(b"objectAtIndex:"), j
                )
                key = self.description(self.send(pm, "key"))
                state = self.send(act, "parameterStateForKey:", self.native_string(key))
                if not state:
                    continue
                variables = self.description(self.send(state, "containedVariables"))
                self.assertNotIn("Unknown Variable", variables)

    def test_raw_health_magnitude_is_a_native_action_output_variable(self):
        workflow = GEN["build_meals_bot_to_apple"]()
        sample = next(a["WFWorkflowActionParameters"] for a in workflow["WFWorkflowActions"]
                      if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.health.quantity.log")
        state = self.parse(sample["WFQuantitySampleQuantity"], "WFQuantityFieldParameter")
        self.assertTrue(state)
        variables = self.description(self.send(state, "containedVariables"))
        self.assertIn("WFActionOutputVariable", variables)
        self.assertNotIn("Unknown Variable", variables)


if __name__ == "__main__":
    unittest.main()
