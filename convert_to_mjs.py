import os
import re

TARGET_DIR = r"D:\Downloads\daluss"

# Directories to skip to prevent corrupting dependencies or git history
IGNORE_DIRS = {'node_modules', '.git', 'dist', 'build'}

def convert_js_to_mjs(directory):
    if not os.path.exists(directory):
        print(f"Error: Directory '{directory}' does not exist.")
        return

    js_files = []

    # 1. Collect all .js file paths
    for root, dirs, files in os.walk(directory):
        dirs[:] = [d for d in dirs if d not in IGNORE_DIRS]
        for file in files:
            if file.endswith('.js'):
                js_files.append(os.path.join(root, file))

    print(f"Found {len(js_files)} .js files in '{directory}'...\n")

    # Regex matches relative imports/exports/requires pointing to .js files (e.g., './utils.js' -> './utils.mjs')
    import_regex = re.compile(r'(import|export|require)\b([^"\']*["\']\.\.?[^"\']*)\.js(["\'])')

    # 2. Update relative import paths inside all relevant files
    for root, dirs, files in os.walk(directory):
        dirs[:] = [d for d in dirs if d not in IGNORE_DIRS]
        for file in files:
            if file.endswith(('.js', '.mjs', '.ts', '.json')):
                file_path = os.path.join(root, file)
                try:
                    with open(file_path, 'r', encoding='utf-8') as f:
                        content = f.read()

                    updated_content = import_regex.sub(r'\1\2.mjs\3', content)

                    if updated_content != content:
                        with open(file_path, 'w', encoding='utf-8') as f:
                            f.write(updated_content)
                        print(f"[UPDATED IMPORTS] {file_path}")
                except Exception as e:
                    print(f"[SKIPPED FILE READ/WRITE] {file_path}: {e}")

    # 3. Rename .js files to .mjs
    for old_path in js_files:
        new_path = old_path[:-3] + '.mjs'
        try:
            os.rename(old_path, new_path)
            print(f"[RENAMED] {os.path.basename(old_path)} -> {os.path.basename(new_path)}")
        except Exception as e:
            print(f"[RENAME FAILED] {old_path}: {e}")

    print("\nConversion complete!")

if __name__ == "__main__":
    convert_js_to_mjs(TARGET_DIR)