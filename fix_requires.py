import os
import re

TARGET_DIR = r"D:\Downloads\daluss"
IGNORE_DIRS = {'node_modules', '.git', 'dist', 'build'}

def enhance_esm_compatibility(directory):
    if not os.path.exists(directory):
        print(f"Error: Directory '{directory}' does not exist.")
        return

    # The bulletproof ESM polyfill for 'require'
    REQUIRE_POLYFILL = "import { createRequire as _createRequire } from 'module';\nconst require = _createRequire(import.meta.url);\n\n"

    # Regexes for handling module.exports
    exports_dict_regex = re.compile(r"module\.exports\s*=\s*\{([^}]+)\}\s*;?")
    named_exports_regex = re.compile(r"(?:module\.)?exports\.([a-zA-Z0-9_]+)\s*=\s*")
    default_export_regex = re.compile(r"module\.exports\s*=\s*([a-zA-Z0-9_]+)\s*;?")

    changed_files_count = 0

    for root, dirs, files in os.walk(directory):
        dirs[:] = [d for d in dirs if d not in IGNORE_DIRS]
        
        for file in files:
            # Target .js, .mjs, and extensionless files (like CLI binaries in bin/)
            if file.endswith(('.js', '.mjs')) or ('.' not in file and 'bin' in root):
                file_path = os.path.join(root, file)
                
                try:
                    with open(file_path, 'r', encoding='utf-8') as f:
                        content = f.read()

                    original_content = content
                    
                    # 1. Polyfill `require` if it's used but not defined
                    if 'require(' in content and 'createRequire' not in content:
                        # Safely insert polyfill after any hashbang (e.g., #!/usr/bin/env node)
                        if content.startswith('#!'):
                            lines = content.split('\n', 1)
                            content = lines[0] + '\n' + REQUIRE_POLYFILL + (lines[1] if len(lines) > 1 else '')
                        else:
                            content = REQUIRE_POLYFILL + content

                    # 2. Fix module.exports
                    content = exports_dict_regex.sub(r"export { \1 };", content)
                    content = named_exports_regex.sub(r"export const \1 = ", content)
                    content = default_export_regex.sub(r"export default \1;", content)

                    if content != original_content:
                        with open(file_path, 'w', encoding='utf-8') as f:
                            f.write(content)
                        print(f"[FIXED] {file_path}")
                        changed_files_count += 1

                except Exception as e:
                    print(f"[SKIPPED] {file_path}: {e}")

    print(f"\n✅ Conversion complete! Fixed {changed_files_count} files.")

if __name__ == "__main__":
    print("Scanning codebase to polyfill CJS/ESM conflicts...\n")
    enhance_esm_compatibility(TARGET_DIR)