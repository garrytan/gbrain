require "test_helper"

class Admin::EventShowPresenterTicketingTest < ActiveSupport::TestCase
  setup do
    @event = events(:launch_party)
    @event.update!(ticketing_mode: "actblue", actblue_form_url: "https://secure.actblue.com/donate/test")
    @presenter = Admin::EventShowPresenter.new(@event, nil)
  end

  test "paid_count returns zero when no payments" do
    assert_equal 0, @presenter.paid_count
  end

  test "paid_count returns count of paid invitations" do
    inv = event_invitations(:verified_user_launch)
    inv.mark_paid!(receipt_id: "AB-P1", amount_cents: 5000)

    presenter = Admin::EventShowPresenter.new(@event, nil)
    assert_equal 1, presenter.paid_count
  end

  test "total_revenue_cents sums paid amounts" do
    inv1 = event_invitations(:verified_user_launch)
    inv1.mark_paid!(receipt_id: "AB-P2", amount_cents: 5000)

    inv2 = event_invitations(:admin_user_launch)
    inv2.mark_paid!(receipt_id: "AB-P3", amount_cents: 10000)

    presenter = Admin::EventShowPresenter.new(@event, nil)
    assert_equal 15000, presenter.total_revenue_cents
  end

  test "total_revenue formats as dollars" do
    inv = event_invitations(:verified_user_launch)
    inv.mark_paid!(receipt_id: "AB-P4", amount_cents: 7550)

    presenter = Admin::EventShowPresenter.new(@event, nil)
    assert_equal "$75.50", presenter.total_revenue
  end

  test "total_revenue returns $0.00 with no payments" do
    assert_equal "$0.00", @presenter.total_revenue
  end
end
