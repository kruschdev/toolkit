import unittest
from krusch_toolkit.decide import (
    decide,
    decide_batch,
    system_one,
    to_system_one_image_data_url,
    classify_architectural_sheet,
    classify_jobsite_photo,
    classify_blueprint_crop,
    calibrate_choice_logprobs,
    System1Decider,
)


class TestSystem1Decide(unittest.TestCase):
    def test_calibrate_choice_logprobs_logsumexp(self):
        top_logprobs = [
            {"token": "YES", "logprob": -0.08},
            {"token": "NO", "logprob": -2.60},
            {"token": "Yes", "logprob": -8.30},
            {"token": " YES", "logprob": -8.80},
        ]
        res = calibrate_choice_logprobs(top_logprobs, ["YES", "NO"])
        self.assertTrue(res["matched_logprobs"])
        self.assertEqual(res["choice"], "YES")
        self.assertGreater(res["confidence"], 0.92)
        self.assertAlmostEqual(res["probabilities"]["YES"] + res["probabilities"]["NO"], 1.0, places=3)

    def test_decide_parses_openai_top_logprobs(self):
        def mock_post(url, payload, timeout_s):
            return {
                "choices": [{
                    "message": {"content": "LOCAL_PACK"},
                    "logprobs": {
                        "content": [{
                            "token": "LOCAL_PACK",
                            "logprob": -0.05,
                            "top_logprobs": [
                                {"token": "LOCAL_PACK", "logprob": -0.05},
                                {"token": "STATEWIDE_STATUTE", "logprob": -3.10},
                                {"token": "ABSTAIN", "logprob": -5.00},
                            ],
                        }]
                    },
                }]
            }

        res = decide(
            state={"jurisdiction": "CA-BERKELEY", "pack": "ca_berkeley.yaml"},
            question="Which authority controls a Berkeley OMI eviction notice?",
            choices=["LOCAL_PACK", "STATEWIDE_STATUTE", "ABSTAIN"],
            http_post=mock_post,
        )
        self.assertEqual(res["mode"], "logprobs")
        self.assertEqual(res["choice"], "LOCAL_PACK")
        self.assertGreater(res["confidence"], 0.94)

    def test_decide_deterministic_fallback_when_offline(self):
        def failing_post(url, payload, timeout_s):
            raise ConnectionError("Offline")

        res = decide(
            state="Berkeley BMC 13.76 requires 50.0% ownership floor and 36-month continuous occupancy.",
            question="Does Berkeley BMC 13.76 require 36-month continuous occupancy?",
            choices=["YES", "NO"],
            http_post=failing_post,
        )
        self.assertEqual(res["mode"], "deterministic_fallback")
        self.assertEqual(res["choice"], "YES")

        res_explicit = decide(
            state="Berkeley BMC 13.76 requires 50.0% ownership floor and 36-month continuous occupancy.",
            question="Does Berkeley BMC 13.76 require 36-month continuous occupancy?",
            choices=["YES", "NO"],
            fallback=True,
        )
        self.assertEqual(res_explicit["mode"], "deterministic_fallback")
        self.assertEqual(res_explicit["choice"], "YES")


    def test_system1_decider_lru_cache_and_batch(self):
        calls = {"count": 0}

        def mock_post(url, payload, timeout_s):
            calls["count"] += 1
            return {
                "choices": [{
                    "message": {"content": "YES"},
                    "logprobs": {
                        "content": [{
                            "top_logprobs": [
                                {"token": "YES", "logprob": -0.02},
                                {"token": "NO", "logprob": -4.00},
                            ]
                        }]
                    },
                }]
            }

        decider = System1Decider(max_cache_size=8, http_post=mock_post)
        r1 = decider.decide("Civ. Code 1950.5", "Is deposit return window 21 calendar days?")
        self.assertFalse(r1["cached"])
        self.assertEqual(r1["choice"], "YES")
        self.assertEqual(calls["count"], 1)

        r2 = decider.decide("Civ. Code 1950.5", "Is deposit return window 21 calendar days?")
        self.assertTrue(r2["cached"])
        self.assertEqual(r2["latency_ms"], 0.0)
        self.assertEqual(calls["count"], 1)

        batch = decide_batch(
            state="Civ. Code 1950.5",
            questions=["Is deposit return window 21 calendar days?", {"question": "Select tier", "choices": ["FLOOR", "CEILING"]}],
            http_post=mock_post,
        )
        self.assertEqual(len(batch), 2)
        self.assertEqual(batch[0]["choice"], "YES")

    def test_decide_logprobs_with_mock_llm_env_and_non_first_top_token(self):
        import os
        from unittest.mock import patch

        with patch.dict(os.environ, {"MOCK_LLM": "1"}):
            def mock_post(url, payload, timeout_s):
                return {
                    "choices": [{
                        "message": {"content": "YES"},
                        "logprobs": {
                            "content": [{
                                "top_logprobs": [
                                    {"token": "NO", "logprob": -3.50},
                                    {"token": "YES", "logprob": -0.04},
                                ]
                            }]
                        },
                    }]
                }

            res = decide(
                state="Test context",
                question="Should highest logprob win even if second in array?",
                choices=["YES", "NO"],
                http_post=mock_post,
                fallback=False,
            )
            self.assertEqual(res["mode"], "logprobs")
            self.assertEqual(res["choice"], "YES")

    def test_decide_validates_state_and_choices(self):
        with self.assertRaises(ValueError):
            decide(state=12345, question="Valid question?")  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            decide(state="ok", question="Valid question?", choices=[])
        with self.assertRaises(ValueError):
            decide(state="ok", question="Valid question?", choices=["ONLY_ONE"])
        with self.assertRaises(ValueError):
            decide(state="ok", question="Valid question?", choices=["YES", ""])

    def test_system_one_and_audit_fix_regressions(self):
        import os
        from unittest.mock import patch

        # T3 & T5: provider="systemone" uses SYSTEM_ONE_URL/MODEL and guards out-of-set choice
        seen = {}

        def s1_post(url, payload, timeout_s):
            seen["url"] = url
            seen["model"] = payload.get("model")
            return {
                "model": "vllm-d3:q4_k_m",
                "answers": {
                    "decision": {"choice": "YES", "probabilities": {"YES": 0.93, "NO": 0.07}},
                },
                "usage": {"input_tokens": 120, "output_tokens": 0},
            }

        with patch.dict(os.environ, {"SYSTEM_ONE_URL": "http://sys1.local:18080", "SYSTEM_ONE_MODEL": "vllm-d3:q4_k_m"}):
            res = decide(state="ctx", question="Ok?", choices=["YES", "NO"], provider="systemone", http_post=s1_post)
            self.assertEqual(seen["url"], "http://sys1.local:18080/v1/systemone")
            self.assertEqual(seen["model"], "vllm-d3:q4_k_m")
            self.assertEqual(res["mode"], "systemone")
            self.assertEqual(res["choice"], "YES")

        # T4 & D2: prefix overlap ('NO' vs 'NONE', longer surface token 'WARNINGS' vs ['WARN', 'WARNING']) and NaN/bool logprobs
        overlap = calibrate_choice_logprobs([{"token": "NONE", "logprob": -0.01}], ["NO", "NONE"])
        self.assertEqual(overlap["choice"], "NONE")
        super_overlap = calibrate_choice_logprobs([{"token": "WARNINGS", "logprob": -0.01}], ["WARN", "WARNING"])
        self.assertEqual(super_overlap["choice"], "WARNING")
        bad_lp = calibrate_choice_logprobs([{"token": "YES", "logprob": float("nan")}, {"token": "NO", "logprob": True}], ["YES", "NO"])
        self.assertFalse(bad_lp["matched_logprobs"])

        # D1 & D4 & D10: System1Decider default choices override without TypeError, empty choices raises ValueError, and CI=true offline fallback
        dec_override = System1Decider(
            choices=["A", "B"],
            http_post=lambda u, p, t: {"choices": [{"message": {"content": "NO"}}]},
        )
        r_ov = dec_override.decide("ctx", "Override?", choices=["YES", "NO"])
        self.assertEqual(r_ov["choice"], "NO")
        with self.assertRaises(ValueError):
            dec_override.decide("ctx", "Empty choices?", choices=[])
        with self.assertRaises(ValueError):
            decide_batch("ctx", [""], provider="systemone", http_post=lambda u, p, t: {})
        with patch.dict(os.environ, {"CI": "true"}):
            ci_res = decide("Berkeley BMC 13.76 requires 36-month continuous occupancy.", "Does Berkeley BMC 13.76 require 36-month continuous occupancy?")
            self.assertEqual(ci_res["mode"], "deterministic_fallback")

        # T6: decide_batch(provider="systemone") issues 1 HTTP call and does not retry-storm on failure
        calls = {"n": 0}

        def fail_post(url, payload, timeout_s):
            calls["n"] += 1
            raise ConnectionError("down")

        batch = decide_batch(state="down", questions=["Q1?", "Q2?", "Q3?"], provider="systemone", http_post=fail_post)
        self.assertEqual(calls["n"], 1)
        self.assertEqual(len(batch), 3)
        self.assertTrue(all(item["mode"] == "deterministic_fallback" for item in batch))

        # T8 & multimodal classify_architectural_sheet parity
        with self.assertRaises(ValueError):
            to_system_one_image_data_url({"data": "   "})
        with self.assertRaises(ValueError):
            to_system_one_image_data_url({"data": b""})

        png_bytes = b"\x89PNG\r\n\x1a\n\x01\x02"
        sheet = classify_architectural_sheet(
            image=png_bytes,
            endpoint="http://127.0.0.1:18080",
            http_post=lambda u, p, t: {
                "model": "vllm-d3:q4_k_m",
                "answers": {
                    "view_type": {"choice": "roof_plan", "probabilities": {"roof_plan": 0.97}},
                    "elevation_angle": {"choice": "not_an_elevation", "probabilities": {"not_an_elevation": 0.99}},
                    "discipline": {"choice": "architectural", "probabilities": {"architectural": 0.98}},
                    "orientation": {"choice": "upright_0", "probabilities": {"upright_0": 0.99}},
                    "is_2d_blueprint": {"noul": 0.99},
                    "has_visual_defect": {"noul": 0.01},
                },
                "usage": {"input_tokens": 1100, "output_tokens": 0},
            },
        )
        self.assertEqual(sheet["view_type"], "roof_plan")
        self.assertAlmostEqual(sheet["view_confidence"], 0.97)

        job_photo = classify_jobsite_photo(
            image=png_bytes,
            endpoint="http://127.0.0.1:18080",
            http_post=lambda u, p, t: {
                "model": "vllm-d3:q4_k_m",
                "answers": {
                    "trade": {"choice": "electrical", "probabilities": {"electrical": 0.95}},
                    "phase": {"choice": "rough_in", "probabilities": {"rough_in": 0.96}},
                    "capture_quality": {"choice": "usable_sharp", "probabilities": {"usable_sharp": 0.98}},
                    "is_blurry_or_unusable": {"noul": 0.02},
                    "has_code_or_safety_hazard": {"noul": 0.14},
                    "shows_exposed_mep": {"noul": 0.97},
                },
                "usage": {"input_tokens": 1340, "output_tokens": 0},
            },
        )
        self.assertEqual(job_photo["trade"], "electrical")
        self.assertEqual(job_photo["phase"], "rough_in")
        self.assertAlmostEqual(job_photo["shows_exposed_mep_prob"], 0.97)

        crop = classify_blueprint_crop(
            image=png_bytes,
            endpoint="http://127.0.0.1:18080",
            http_post=lambda u, p, t: {
                "model": "vllm-d3:q4_k_m",
                "answers": {
                    "crop_kind": {"choice": "detail_callout", "probabilities": {"detail_callout": 0.93}},
                    "orientation": {"choice": "upright_0", "probabilities": {"upright_0": 0.99}},
                    "has_scale_bar_or_text": {"noul": 0.86},
                    "has_dimension_strings": {"noul": 0.94},
                },
                "usage": {"input_tokens": 1120, "output_tokens": 0},
            },
        )
        self.assertEqual(crop["crop_kind"], "detail_callout")
        self.assertAlmostEqual(crop["has_scale_bar_or_text_prob"], 0.86)

        # T9: max_cache_size=0 and model-distinct cache keys
        zero_dec = System1Decider(
            max_cache_size=0,
            http_post=lambda u, p, t: {"choices": [{"message": {"content": "YES"}}]},
        )
        r0 = zero_dec.decide("ctx", "Q?")
        self.assertEqual(r0["choice"], "YES")
        self.assertEqual(len(zero_dec._cache), 0)


if __name__ == "__main__":
    unittest.main()
