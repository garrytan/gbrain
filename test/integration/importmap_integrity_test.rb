require "test_helper"

class ImportmapIntegrityTest < ActiveSupport::TestCase
  # Catches missing importmap pins before they silently break controllers at runtime.
  #
  # Rails importmap resolves modules by pinned name only — relative paths like
  # "../utils/foo" don't work and silently fail, taking down the entire controller.
  # This test scans all Stimulus controllers for import statements and verifies
  # every imported module is resolvable via config/importmap.rb.

  CONTROLLERS_DIR = Rails.root.join("app/javascript/controllers")
  IMPORTMAP_FILE  = Rails.root.join("config/importmap.rb")
  PACKAGE_JSON    = Rails.root.join("package.json")

  test "all controller imports are resolvable via importmap" do
    pinned_modules = parse_pinned_modules
    npm_packages   = parse_npm_packages
    unresolvable   = []

    controller_files.each do |file|
      extract_imports(file).each do |mod|
        next if resolvable?(mod, pinned_modules, npm_packages)
        unresolvable << { file: relative_path(file), module: mod }
      end
    end

    if unresolvable.any?
      message = "Unresolvable imports found (add pin to config/importmap.rb):\n"
      unresolvable.each do |entry|
        message += "  #{entry[:file]}: import from \"#{entry[:module]}\"\n"
      end
      flunk message
    else
      assert true
    end
  end

  test "no relative parent imports in controllers" do
    relative_imports = []

    controller_files.each do |file|
      File.readlines(file).each_with_index do |line, i|
        if line =~ /^\s*import\s+.*from\s+["'](\.\.\/)/
          relative_imports << { file: relative_path(file), line: i + 1, code: line.strip }
        end
      end
    end

    if relative_imports.any?
      message = "Relative parent imports in controllers will silently fail with importmap:\n"
      relative_imports.each do |entry|
        message += "  #{entry[:file]}:#{entry[:line]}: #{entry[:code]}\n"
      end
      message += "\nUse pinned module names instead (e.g., \"utils/foo\" not \"../utils/foo\")"
      flunk message
    else
      assert true
    end
  end

  private

  # Only scan actual controller files, not test files
  def controller_files
    Dir.glob(CONTROLLERS_DIR.join("**/*.js")).reject { |f| f.end_with?(".test.js") }
  end

  def parse_pinned_modules
    pins = Set.new
    content = File.read(IMPORTMAP_FILE)

    # Single pins: pin "module_name"
    content.scan(/^\s*pin\s+["']([^"']+)["']/).each { |m| pins.add(m[0]) }

    # pin_all_from "dir", under: "namespace" — resolves as "namespace/filename"
    content.scan(/^\s*pin_all_from\s+["']([^"']+)["'].*under:\s*["']([^"']+)["']/).each do |dir, namespace|
      full_dir = Rails.root.join(dir)
      next unless full_dir.exist?

      Dir.glob(full_dir.join("**/*.js")).each do |f|
        next if f.end_with?(".test.js")
        relative = Pathname.new(f).relative_path_from(full_dir).to_s.sub(/\.js$/, "")
        pins.add("#{namespace}/#{relative}")
      end
    end

    pins
  end

  def parse_npm_packages
    return Set.new unless PACKAGE_JSON.exist?
    pkg = JSON.parse(File.read(PACKAGE_JSON))
    deps = (pkg["dependencies"] || {}).keys + (pkg["devDependencies"] || {}).keys
    Set.new(deps)
  end

  def extract_imports(file)
    imports = []
    File.readlines(file).each do |line|
      if line =~ /^\s*import\s+.*from\s+["']([^"']+)["']/
        imports << $1
      end
    end
    imports
  end

  def resolvable?(mod, pinned_modules, npm_packages)
    # Exact pin match
    return true if pinned_modules.include?(mod)

    # Relative import within same directory (e.g., "./application" in index.js)
    return true if mod.start_with?("./")

    # Pinned namespace match (e.g., "utils/textarea_insert" resolves if pinned)
    return true if pinned_modules.include?(mod)

    # npm package (loaded via package.json — may use CDN or other mechanism)
    pkg_name = mod.start_with?("@") ? mod.split("/")[0..1].join("/") : mod.split("/").first
    return true if npm_packages.include?(pkg_name)

    false
  end

  def relative_path(file)
    Pathname.new(file).relative_path_from(Rails.root).to_s
  end
end
