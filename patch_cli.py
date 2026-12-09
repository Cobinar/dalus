import os
from pathlib import Path

# Base directory to scan (defaults to where the script is executed)
TARGET_DIR = Path(".")

# Direct string replacements to perform across all .mjs files
REPLACEMENTS = [
    ("https://8bnk.dalus.cobinar.com", "https://dalus.cobinar.com"),
    ("http://8bnk.dalus.cobinar.com", "https://dalus.cobinar.com"),
    ("8bnk.dalus.cobinar.com", "dalus.cobinar.com"),
]

# Folders to ignore during search
EXCLUDED_FOLDERS = {"node_modules", ".git", "dist", "build"}

def patch_mjs_files(base_path: Path):
    modified_files_count = 0
    scanned_files_count = 0

    print(f"🔍 Scanning '.mjs' files in: {base_path.resolve()}\n")

    for file_path in base_path.rglob("*.mjs"):
        # Skip excluded directories
        if any(part in file_path.parts for part in EXCLUDED_FOLDERS):
            continue

        scanned_files_count += 1
        
        try:
            content = file_path.read_text(encoding="utf-8")
        except Exception as err:
            print(f"⚠️  Skipping {file_path} (could not read file): {err}")
            continue

        new_content = content
        changes = []

        # Perform replacement line by line to track changes with line numbers
        lines = content.splitlines()
        for idx, line in enumerate(lines, start=1):
            updated_line = line
            for old_str, new_str in REPLACEMENTS:
                if old_str in updated_line:
                    updated_line = updated_line.replace(old_str, new_str)

            if updated_line != line:
                changes.append((idx, line.strip(), updated_line.strip()))

        # Perform global replacements on the full content
        for old_str, new_str in REPLACEMENTS:
            new_content = new_content.replace(old_str, new_str)

        # Write changes back if content was modified
        if new_content != content:
            file_path.write_text(new_content, encoding="utf-8")
            modified_files_count += 1
            print(f"✅ Updated: {file_path}")
            for line_num, old_line, new_line in changes:
                print(f"   Line {line_num}:")
                print(f"     - Old: {old_line}")
                print(f"     + New: {new_line}")
            print()

    print("=" * 60)
    print(f"Finished! Scanned {scanned_files_count} file(s). Updated {modified_files_count} file(s).")

if __name__ == "__main__":
    patch_mjs_files(TARGET_DIR)