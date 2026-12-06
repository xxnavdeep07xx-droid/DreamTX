"""Regression tests for the generated Android manifest patcher."""
import importlib.util
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("write_android_host.py")
SPEC = importlib.util.spec_from_file_location("write_android_host", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MODULE)


class InternetPermissionTests(unittest.TestCase):
    def _patch(self, text: str) -> str:
        with tempfile.TemporaryDirectory() as directory:
            manifest = Path(directory) / "AndroidManifest.xml"
            manifest.write_text(text)
            MODULE._inject_internet_permission(str(manifest))
            return manifest.read_text()

    def test_adds_internet_permission_before_application(self):
        result = self._patch(
            '<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n'
            '    <application android:label="DreamTX">\n'
            '    </application>\n'
            '</manifest>\n'
        )
        self.assertLess(
            result.index('android:name="android.permission.INTERNET"'),
            result.index("<application"),
        )

    def test_existing_permission_is_not_duplicated(self):
        source = (
            '<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n'
            '    <uses-permission android:name="android.permission.INTERNET" />\n'
            '    <application android:label="DreamTX">\n'
            '    </application>\n'
            '</manifest>\n'
        )
        result = self._patch(source)
        self.assertEqual(
            result.count('android:name="android.permission.INTERNET"'), 1
        )

    def test_fails_loudly_if_manifest_has_no_application_anchor(self):
        with self.assertRaisesRegex(RuntimeError, "cannot find <application>"):
            self._patch('<manifest></manifest>\n')


if __name__ == "__main__":
    unittest.main()
