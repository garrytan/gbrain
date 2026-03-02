require "test_helper"

class SafeTextPatcherTest < ActiveSupport::TestCase
  test "applies a single patch with unique occurrence" do
    body = "The vote passed 12-1 on Tuesday."
    patches = [{ original_text: "12-1", patched_text: "[12-1](https://example.com)" }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal "The vote passed [12-1](https://example.com) on Tuesday.", result[:patched_body]
    assert_equal 1, result[:applied_count]
    assert_equal 0, result[:skipped_count]
    assert patches.first[:applied]
  end

  test "applies multiple patches" do
    body = "Apple grew 15% while Google grew 20%."
    patches = [
      { original_text: "Apple grew 15%", patched_text: "[Apple grew 15%](https://a.com)" },
      { original_text: "Google grew 20%", patched_text: "[Google grew 20%](https://g.com)" }
    ]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal "[Apple grew 15%](https://a.com) while [Google grew 20%](https://g.com).", result[:patched_body]
    assert_equal 2, result[:applied_count]
    assert_equal 0, result[:skipped_count]
  end

  test "skips patch when original_text appears more than once" do
    body = "The tax was 10%. Later the tax was 10%."
    patches = [{ original_text: "10%", patched_text: "[10%](https://example.com)" }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal body, result[:patched_body], "Body should be unchanged"
    assert_equal 0, result[:applied_count]
    assert_equal 1, result[:skipped_count]
    refute patches.first[:applied]
  end

  test "skips patch when original_text not found" do
    body = "No match here."
    patches = [{ original_text: "missing phrase", patched_text: "replacement" }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal body, result[:patched_body]
    assert_equal 0, result[:applied_count]
    assert_equal 1, result[:skipped_count]
  end

  test "skips patch when original_text is blank" do
    body = "Some text."
    patches = [{ original_text: "", patched_text: "replacement" }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal 0, result[:applied_count]
    assert_equal 1, result[:skipped_count]
  end

  test "skips patch when patched_text is blank" do
    body = "Some text."
    patches = [{ original_text: "Some", patched_text: "" }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal 0, result[:applied_count]
    assert_equal 1, result[:skipped_count]
  end

  test "skips patch when original equals replacement" do
    body = "Unchanged text."
    patches = [{ original_text: "Unchanged", patched_text: "Unchanged" }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal 0, result[:applied_count]
    assert_equal 1, result[:skipped_count]
  end

  test "handles mixed applied and skipped patches" do
    body = "Alpha is unique. Beta appears Beta twice."
    patches = [
      { original_text: "Alpha is unique", patched_text: "[Alpha](https://a.com) is unique" },
      { original_text: "Beta", patched_text: "[Beta](https://b.com)" }
    ]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal 1, result[:applied_count]
    assert_equal 1, result[:skipped_count]
    assert_includes result[:patched_body], "[Alpha](https://a.com)"
    refute_includes result[:patched_body], "[Beta](https://b.com)"
  end

  test "empty patches array returns unchanged body" do
    body = "Some text."
    result = SafeTextPatcher.apply_patches(body, [])

    assert_equal body, result[:patched_body]
    assert_equal 0, result[:applied_count]
    assert_equal 0, result[:skipped_count]
  end

  # --- replace_all tests ---

  test "replace_all replaces all occurrences when text appears multiple times" do
    body = "See https://broken.com/page for details. Sources: https://broken.com/page"
    patches = [{ original_text: "https://broken.com/page", patched_text: "https://fixed.com/page", replace_all: true }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal "See https://fixed.com/page for details. Sources: https://fixed.com/page", result[:patched_body]
    assert_equal 1, result[:applied_count]
    assert_equal 0, result[:skipped_count]
    assert patches.first[:applied]
  end

  test "replace_all skips when text not found" do
    body = "No matching URL here."
    patches = [{ original_text: "https://missing.com", patched_text: "https://fixed.com", replace_all: true }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal body, result[:patched_body]
    assert_equal 0, result[:applied_count]
    assert_equal 1, result[:skipped_count]
    assert_equal "Text not found in body", patches.first[:skip_reason]
  end

  test "replace_all works with single occurrence" do
    body = "Visit https://example.com/old for info."
    patches = [{ original_text: "https://example.com/old", patched_text: "https://example.com/new", replace_all: true }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal "Visit https://example.com/new for info.", result[:patched_body]
    assert_equal 1, result[:applied_count]
    assert patches.first[:applied]
  end

  # --- skip_reason tests ---

  test "skip_reason set when text not found" do
    body = "Nothing matches."
    patches = [{ original_text: "absent text", patched_text: "replacement" }]

    SafeTextPatcher.apply_patches(body, patches)

    assert_equal "Text not found in body", patches.first[:skip_reason]
  end

  test "skip_reason set when text appears multiple times" do
    body = "The word word appears twice."
    patches = [{ original_text: "word", patched_text: "term" }]

    SafeTextPatcher.apply_patches(body, patches)

    assert_equal "Text appears multiple times in body", patches.first[:skip_reason]
  end

  test "skip_reason set for blank or identical text" do
    body = "Some text."
    patches = [{ original_text: "Some", patched_text: "Some" }]

    SafeTextPatcher.apply_patches(body, patches)

    assert_equal "Original and replacement are blank or identical", patches.first[:skip_reason]
  end
end
