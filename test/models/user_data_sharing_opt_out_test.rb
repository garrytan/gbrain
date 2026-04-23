require "test_helper"

class UserDataSharingOptOutTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
  end

  test "data_sharing_opt_out? is false when column is nil" do
    @user.update!(data_sharing_opt_out: nil)
    assert_not @user.data_sharing_opt_out?
  end

  test "data_sharing_opt_out? is true when a record is present" do
    @user.update!(data_sharing_opt_out: { "categories" => ["sale_of_personal_info"] })
    assert @user.data_sharing_opt_out?
  end

  test "data_sharing_opt_out? is false for empty hash" do
    @user.update!(data_sharing_opt_out: {})
    assert_not @user.data_sharing_opt_out?
  end

  test "opted_out_of_data_sharing_category? is false when column is nil" do
    @user.update!(data_sharing_opt_out: nil)
    User::DATA_SHARING_OPT_OUT_CATEGORIES.each do |cat|
      assert_not @user.opted_out_of_data_sharing_category?(cat), "expected false for #{cat}"
    end
  end

  test "opted_out_of_data_sharing_category? is false when categories key is missing" do
    @user.update!(data_sharing_opt_out: { "requested_at" => "2026-04-22T00:00:00Z" })
    assert_not @user.opted_out_of_data_sharing_category?("sale_of_personal_info")
  end

  test "opted_out_of_data_sharing_category? returns true only for listed categories" do
    @user.update!(data_sharing_opt_out: { "categories" => ["sale_of_personal_info"] })
    assert @user.opted_out_of_data_sharing_category?("sale_of_personal_info")
    assert_not @user.opted_out_of_data_sharing_category?("advertising_partners")
    assert_not @user.opted_out_of_data_sharing_category?("similar_viewpoint_partners")
  end

  test "opted_out_of_data_sharing_category? accepts symbol and string equivalently" do
    @user.update!(data_sharing_opt_out: { "categories" => ["advertising_partners"] })
    assert @user.opted_out_of_data_sharing_category?(:advertising_partners)
    assert @user.opted_out_of_data_sharing_category?("advertising_partners")
  end

  test "opted_out_of_data_sharing_category? returns false for unknown category key" do
    @user.update!(data_sharing_opt_out: { "categories" => ["advertising_partners"] })
    assert_not @user.opted_out_of_data_sharing_category?("not_a_real_category")
  end

  test "DATA_SHARING_OPT_OUT_CATEGORIES contains the three privacy-policy sections" do
    assert_equal %w[advertising_partners sale_of_personal_info similar_viewpoint_partners].sort,
      User::DATA_SHARING_OPT_OUT_CATEGORIES.sort
  end
end
