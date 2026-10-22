import importlib.machinery
import importlib.util
from pathlib import Path
import py_compile
import shutil
import tempfile
import unittest

from opencode_harness2.provenance import manifest, verify_upstream


class ProvenanceTests(unittest.TestCase):
    def test_installed_upstream_matches_all_pinned_sources(self):
        result = verify_upstream()
        self.assertEqual(result["commit"], "1cfe254e8d25b15f37048c3730134686abe60335")
        self.assertEqual(result["files_verified"], len(manifest()["files"]))
        self.assertGreaterEqual(result["files_verified"], 39)

    def test_modified_or_missing_core_fails_before_inference(self):
        installed = Path(importlib.util.find_spec("harness2").origin).parent
        with tempfile.TemporaryDirectory() as temporary:
            target = Path(temporary) / "harness2"
            shutil.copytree(installed, target)
            path = target / "core/recursion.py"
            path.write_text(path.read_text() + "\n# unintended change\n")
            with self.assertRaisesRegex(RuntimeError, "changed core/recursion.py"):
                verify_upstream(target)
            path.unlink()
            with self.assertRaisesRegex(RuntimeError, "missing core/recursion.py"):
                verify_upstream(target)

    def test_unverified_packages_and_import_files_cannot_shadow_pinned_sources(self):
        installed = Path(importlib.util.find_spec("harness2").origin).parent
        for relative in (
            "core/recursion/__init__.py", "core/extra.py", "core/extra.pyc",
            "core/recursion" + importlib.machinery.EXTENSION_SUFFIXES[0],
        ):
            with self.subTest(relative=relative), tempfile.TemporaryDirectory() as temporary:
                target = Path(temporary) / "harness2"
                shutil.copytree(installed, target)
                extra = target / relative
                extra.parent.mkdir(parents=True, exist_ok=True)
                extra.write_text("UNVERIFIED_IMPORT = True\n")
                for pinned in manifest()["files"]:
                    self.assertEqual((target / pinned).read_bytes(), (installed / pinned).read_bytes())
                if relative.endswith("recursion/__init__.py"):
                    spec = importlib.machinery.PathFinder.find_spec("harness2.core.recursion", [str(target / "core")])
                    self.assertEqual(spec.origin, str(extra))
                with self.assertRaisesRegex(RuntimeError, "unexpected " + relative):
                    verify_upstream(target)

    def test_symlinked_source_files_and_directories_are_rejected(self):
        installed = Path(importlib.util.find_spec("harness2").origin).parent
        for relative in ("core/recursion.py", "core"):
            with self.subTest(relative=relative), tempfile.TemporaryDirectory() as temporary:
                target = Path(temporary) / "harness2"
                shutil.copytree(installed, target)
                link = target / relative
                if link.is_dir():
                    shutil.rmtree(link)
                else:
                    link.unlink()
                link.symlink_to(installed / relative, target_is_directory=relative == "core")
                with self.assertRaisesRegex(RuntimeError, "symlink " + relative):
                    verify_upstream(target)

    def test_generated_bytecode_and_noncode_files_remain_compatible(self):
        installed = Path(importlib.util.find_spec("harness2").origin).parent
        with tempfile.TemporaryDirectory() as temporary:
            target = Path(temporary) / "harness2"
            shutil.copytree(installed, target)
            py_compile.compile(str(target / "core/recursion.py"), doraise=True)
            (target / "README.md").write_text("Local installation notes\n")
            self.assertEqual(verify_upstream(target)["files_verified"], 39)


if __name__ == "__main__":
    unittest.main()
