require "application_system_test_case"

# Smoke test that the email block builder loads for a generic run with the
# expected structure (block list visible, preview visible, add menu visible).
# Detailed interaction tests (drag/drop, keyboard reorder, save indicator)
# are TODO for a follow-up.
class Admin::EmailBuilderTest < ApplicationSystemTestCase
  setup do
    @admin = users(:admin_user)
    sign_in_as_admin
  end

  test "builder loads for a generic run with list, preview, and add menu" do
    skip "filled in once Admin::GenericEmailRunsController#builder lands (commit 8)"
  end
end
