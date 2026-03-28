require "test_helper"

class Admin::XAccountsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @account = x_accounts(:garrytan)
    sign_in_as @admin
  end

  test "index renders successfully" do
    get admin_x_accounts_path
    assert_response :success
  end

  test "index requires admin" do
    sign_out
    sign_in_as users(:regular_user)
    get admin_x_accounts_path
    assert_redirected_to root_path
  end

  test "show renders successfully" do
    get admin_x_account_path(@account)
    assert_response :success
  end

  test "new renders form" do
    get new_admin_x_account_path
    assert_response :success
  end

  test "create with valid params" do
    XApiService.any_instance.stubs(:lookup_user).returns(nil)

    assert_difference "XAccount.count", 1 do
      post admin_x_accounts_path, params: {
        x_account: {
          username: "newtestuser",
          display_name: "New Test User",
          active: true
        }
      }
    end
    assert_redirected_to admin_x_account_path(XAccount.last)
  end

  test "create with X API lookup success" do
    XApiService.any_instance.stubs(:lookup_user).returns({
      "id" => "999888777",
      "name" => "Looked Up User"
    })

    post admin_x_accounts_path, params: {
      x_account: {
        username: "lookedup",
        active: true
      }
    }
    account = XAccount.last
    assert_equal "999888777", account.user_id.to_s
    assert_equal "Looked Up User", account.display_name
  end

  test "create with X API lookup failure still creates account" do
    XApiService.any_instance.stubs(:lookup_user).raises(StandardError.new("API down"))

    assert_difference "XAccount.count", 1 do
      post admin_x_accounts_path, params: {
        x_account: {
          username: "apifail",
          display_name: "Manual Name",
          active: true
        }
      }
    end
  end

  test "edit renders form" do
    get edit_admin_x_account_path(@account)
    assert_response :success
  end

  test "update with valid params" do
    patch admin_x_account_path(@account), params: {
      x_account: { display_name: "Updated Display Name" }
    }
    assert_redirected_to admin_x_account_path(@account)
    assert_equal "Updated Display Name", @account.reload.display_name
  end

  test "destroy removes account" do
    account = x_accounts(:inactive_account)
    assert_difference "XAccount.count", -1 do
      delete admin_x_account_path(account)
    end
    assert_redirected_to admin_x_accounts_path
  end

  test "index shows article source column for enabled accounts" do
    get admin_x_accounts_path
    assert_response :success
    assert_match "Initial Source of Generated Articles", response.body
    # Garry's fixture has can_become_root_content_source: true
    assert_select "td .badge-success", text: "TRUE"
  end

  test "update can toggle can_become_root_content_source" do
    account = x_accounts(:growsf)
    refute account.can_become_root_content_source?

    patch admin_x_account_path(account), params: {
      x_account: { can_become_root_content_source: true }
    }
    assert_redirected_to admin_x_account_path(account)
    assert account.reload.can_become_root_content_source?
  end

  test "sync without date range queues normal sync" do
    assert_enqueued_with(job: XIngestionJob, args: [@account.id]) do
      post sync_admin_x_account_path(@account)
    end
    assert_redirected_to admin_x_account_path(@account)
    assert_match "Sync started", flash[:notice]
  end

  test "sync with since_date queues backfill" do
    assert_enqueued_with(job: XIngestionJob) do
      post sync_admin_x_account_path(@account), params: { since_date: "2026-03-14" }
    end
    assert_redirected_to admin_x_account_path(@account)
    assert_match "Backfill started", flash[:notice]
    assert_match "Mar 14", flash[:notice]
  end
end
