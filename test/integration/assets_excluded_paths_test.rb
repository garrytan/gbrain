# frozen_string_literal: true

require "test_helper"

# End-to-end verification that the asset-leak fixes work at the HTTP layer.
#
# Propshaft 1.x cannot subdirectory-exclude files from a load-path entry
# (excluded_paths only removes whole entries by exact-string match), so
# Propshaft still indexes `react/**/*.tsx`, `react/test/**/*.test.tsx`,
# and `test_mocks/**`. The leak fix relies on
# `lib/block_sensitive_assets_middleware.rb` to 404 those URLs at the
# Rack layer. These tests assert the leak is closed regardless of what
# Propshaft indexes.
class AssetsExcludedPathsTest < ActionDispatch::IntegrationTest
  # ─── HTTP-level: sensitive paths must 404 ──────────────────

  test "raw .tsx URL returns 404 (middleware blocks)" do
    get "/assets/react/ChatApp.tsx"
    assert_response :not_found
  end

  test "digested .tsx URL returns 404 (middleware blocks)" do
    get "/assets/react/ChatApp-deadbeef.tsx"
    assert_response :not_found
  end

  test "vitest test file URL returns 404 (middleware blocks)" do
    get "/assets/react/test/ChatApp.test-deadbeef.tsx"
    assert_response :not_found
  end

  test "raw .ts URL returns 404 (middleware blocks)" do
    get "/assets/types/global.d.ts"
    assert_response :not_found
  end

  test "test_mocks/*.js URL returns 404 (middleware blocks)" do
    get "/assets/test_mocks/actioncable.js"
    assert_response :not_found
  end

  test "test_mocks/<anything> URL returns 404 (middleware blocks)" do
    get "/assets/test_mocks/something-deadbeef.js"
    assert_response :not_found
  end

  test "any .js.map URL returns 404 (middleware blocks)" do
    get "/assets/ChatApp-deadbeef.js.map"
    assert_response :not_found
  end

  test "Propshaft .manifest.json URL returns 404 (middleware blocks)" do
    get "/assets/.manifest.json"
    assert_response :not_found
  end
end
