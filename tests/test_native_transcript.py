import unittest

import native_host


class NativeTranscriptTests(unittest.TestCase):
    def test_normalizes_and_sorts_millisecond_segments(self):
        segments = native_host.normalize_segments(
            [
                {"begin_time": 2500, "end_time": 4000, "text": "第二句"},
                {"begin_time": 500, "end_time": 2000, "text": "第一句"},
            ],
            time_unit="milliseconds",
        )
        self.assertEqual([item["start"] for item in segments], [0.5, 2.5])
        self.assertEqual([item["text"] for item in segments], ["第一句", "第二句"])

    def test_markdown_uses_program_chapters_not_asr_segments(self):
        markdown = native_host.markdown_transcript(
            "测试单集",
            {
                "text": "开场。第一部分，有标点！第二部分也有。",
                "segments": [
                    {"start": 5, "end": 9, "text": "开场"},
                    {"start": 65, "end": 70, "text": "第一部分有标点"},
                    {"start": 125, "end": 130, "text": "第二部分也有"},
                ],
            },
            episode_id="abc_123",
            episode_url="https://www.xiaoyuzhoufm.com/episode/abc_123",
            timeline=[
                {"seconds": 60, "title": "话题一"},
                {"seconds": 120, "title": "话题二"},
            ],
        )
        self.assertIn(
            "> 原始单集：<https://www.xiaoyuzhoufm.com/episode/abc_123>",
            markdown,
        )
        self.assertIn("[01:00] 话题一", markdown)
        self.assertIn("### 开场", markdown)
        self.assertIn("话题二", markdown)
        self.assertNotIn("cosmos://", markdown)
        self.assertNotIn("utm_source", markdown)
        self.assertIn("开场。", markdown)
        self.assertIn("第一部分，有标点！", markdown)
        self.assertIn("第二部分也有。", markdown)
        self.assertLess(markdown.index("第一部分"), markdown.index("第二部分"))

    def test_source_link_renders_for_any_https_feed(self):
        markdown = native_host.markdown_transcript(
            "任意源单集",
            {"text": "正文内容", "segments": []},
            episode_url="https://example.com/episode/1",
        )
        self.assertIn("> 原始单集：<https://example.com/episode/1>", markdown)

    def test_no_program_timeline_outputs_continuous_text(self):
        markdown = native_host.markdown_transcript(
            "无时间戳",
            {
                "text": "仅有连续纯文本",
                "segments": [
                    {"start": 1, "end": 2, "text": "仅"},
                    {"start": 2, "end": 3, "text": "有"},
                ],
            },
        )
        self.assertIn("仅有连续纯文本", markdown)
        self.assertNotIn("cosmos://", markdown)

    def test_pause_based_punctuation_fallback(self):
        text = native_host.join_segment_text(
            [
                {"start": 0.0, "end": 0.5, "text": "第一句"},
                {"start": 0.9, "end": 1.3, "text": "继续说明"},
                {"start": 2.2, "end": 2.8, "text": "第二句"},
            ]
        )
        self.assertEqual(text, "第一句，继续说明。第二句")

    def test_topic_sections_preserve_original_headings(self):
        sections = native_host.split_topic_sections(
            "# 标题\n\n## 转写正文\n\n"
            "### 开场\n\n开场内容。\n\n"
            "### [02:04](https://example.com/?t=124) 话题一\n\n话题内容。\n"
        )
        self.assertEqual(len(sections), 2)
        self.assertEqual(sections[0]["heading"], "开场")
        self.assertEqual(
            sections[1]["heading"],
            "[02:04](https://example.com/?t=124) 话题一",
        )
        self.assertEqual(sections[1]["body"], "话题内容。")


import json
import tempfile
from pathlib import Path


class BackupFileTests(unittest.TestCase):
    def test_default_backup_directory_points_to_documents(self):
        path = native_host.default_backup_directory()
        self.assertEqual(path.name, "PodDesk")
        self.assertEqual(path.parent.name, "Documents")

    def test_write_then_read_backup_roundtrip(self):
        backup = {
            "app": "PodDesk",
            "backupVersion": 1,
            "createdAt": "2026-12-25T00:00:00Z",
            "data": {"feeds": [{"url": "https://a.com/feed.xml"}], "blockedDiscover": ["b1"]},
        }
        with tempfile.TemporaryDirectory() as tmp:
            written = native_host.write_backup_file(tmp, backup)
            self.assertTrue(Path(written["path"]).is_file())
            loaded = native_host.read_backup_file(written["path"])
        self.assertEqual(loaded["backup"]["data"]["feeds"][0]["url"], "https://a.com/feed.xml")
        self.assertEqual(loaded["backup"]["data"]["blockedDiscover"], ["b1"])

    def test_read_rejects_non_poddesk_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "poddesk-backup.json"
            bad.write_text(json.dumps({"app": "Other", "data": {}}), encoding="utf-8")
            with self.assertRaises(ValueError):
                native_host.read_backup_file(str(bad))

    def test_read_rejects_missing_file(self):
        with self.assertRaises(ValueError):
            native_host.read_backup_file("/nonexistent/poddesk-backup.json")


if __name__ == "__main__":
    unittest.main()
