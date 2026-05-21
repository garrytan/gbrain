defmodule GBrainWeb.Billing.CheckoutControllerTest do
  # async: false — the Stripe stub swap goes through Application env,
  # which is process-global. async would leak between tests in this
  # file.
  use GBrainWeb.ConnCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Billing.StripeStub
  import Ecto.Query, only: [from: 2]

  setup do
    prior = Application.get_env(:gbrain, :stripe_module)
    Application.put_env(:gbrain, :stripe_module, StripeStub)
    StripeStub.reset()

    on_exit(fn ->
      if prior,
        do: Application.put_env(:gbrain, :stripe_module, prior),
        else: Application.delete_env(:gbrain, :stripe_module)
    end)

    :ok
  end

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "GET /checkout/harness — tier picker" do
    test "anonymous visit bounces to /sign-in", %{conn: conn} do
      conn = get(conn, ~p"/checkout/harness")
      assert redirected_to(conn) =~ "/sign-in"
    end

    test "signed-in user sees a picker with every sellable tier", %{conn: conn} do
      user = user_fixture()
      conn = conn |> session_as(user) |> get(~p"/checkout/harness")
      body = html_response(conn, 200)

      for plan <- GBrain.Plans.sellable() do
        assert body =~ plan.name,
               "expected the picker to list the #{plan.name} tier"
      end

      # Comp / internal tiers (price 0) like bring-your-own-key are
      # not on the picker — they're only reachable via promo links.
      refute body =~ "Bring your own key",
             "comp tiers must not leak into the public picker"
    end
  end

  describe "POST /checkout/credit-pack — buy a credit pack" do
    test "anonymous POST bounces to /sign-in with the credit-pack URL preserved",
         %{conn: conn} do
      conn = post(conn, ~p"/checkout/credit-pack")
      assert redirected_to(conn) =~ "/sign-in"
      assert redirected_to(conn) =~ "credit-pack"
    end

    test "signed-in user: passes org.id + customer_email to Stripe and redirects to the session URL",
         %{conn: conn} do
      user = user_fixture()

      StripeStub.expect(
        :create_credit_pack_checkout_session,
        {:ok, %{session_id: "cs_test_credit_pack", url: "https://checkout.stripe.com/c/x"}}
      )

      conn = conn |> session_as(user) |> post(~p"/checkout/credit-pack")

      assert redirected_to(conn, 302) == "https://checkout.stripe.com/c/x"

      assert [{org_id, opts}] = StripeStub.calls(:create_credit_pack_checkout_session)
      assert is_integer(org_id)
      assert Keyword.get(opts, :customer_email) == user.email
      assert Keyword.get(opts, :success_url) =~ "/workspace?credits_added=1"
      assert Keyword.get(opts, :cancel_url) =~ "/workspace"
    end

    test "Stripe error flashes and bounces back to /workspace (no redirect to checkout)",
         %{conn: conn} do
      user = user_fixture()
      StripeStub.expect(:create_credit_pack_checkout_session, {:error, "Stripe 503: down"})

      conn = conn |> session_as(user) |> post(~p"/checkout/credit-pack")

      assert redirected_to(conn) == "/workspace"
      refute redirected_to(conn) =~ "stripe.com"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "Couldn't start"
    end
  end

  describe "GET /checkout/harness/:plan_id — start checkout" do
    test "anonymous visit bounces to /sign-in with the plan preserved", %{conn: conn} do
      conn = get(conn, ~p"/checkout/harness/explorer")
      assert redirected_to(conn) =~ "/sign-in"
      assert redirected_to(conn) =~ "explorer"
    end

    test "unknown plan flashes and returns to the picker", %{conn: conn} do
      user = user_fixture()
      conn = conn |> session_as(user) |> get(~p"/checkout/harness/does-not-exist")
      assert redirected_to(conn) == "/checkout/harness"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "doesn't exist"
    end

    test "signed-in user with a known plan: passes client_reference_id + redirects",
         %{conn: conn} do
      user = user_fixture()
      plan = GBrain.Plans.default()

      StripeStub.expect(:ensure_price, {:ok, "price_test_explorer"})

      StripeStub.expect(
        :create_checkout_session,
        {:ok, %{session_id: "cs_test_h", url: "https://checkout.stripe.com/c/harness"}}
      )

      conn = conn |> session_as(user) |> get(~p"/checkout/harness/#{plan.id}")

      assert redirected_to(conn, 302) == "https://checkout.stripe.com/c/harness"

      assert [{"price_test_explorer", opts}] = StripeStub.calls(:create_checkout_session)
      # client_reference_id ties the Stripe session back to (user, org, plan)
      # so the success-side check can refuse forwarded links.
      assert Keyword.get(opts, :client_reference_id) =~ ~r/^#{user.id}:\d+:#{plan.id}$/
      assert Keyword.get(opts, :customer_email) == user.email
    end
  end

  describe "GET /checkout/success without a session_id" do
    test "redirects home with a flash", %{conn: conn} do
      conn = get(conn, ~p"/checkout/success")
      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "Missing"
    end
  end

  describe "GET /checkout/success — payment authorization" do
    test "session whose client_reference_id belongs to a different user → unauthorized + /",
         %{conn: conn} do
      user = user_fixture()
      attacker = user_fixture()

      StripeStub.expect(
        :retrieve_checkout_session,
        {:ok,
         %{
           "payment_status" => "paid",
           "client_reference_id" => "#{user.id}:1:explorer",
           "subscription" => "sub_paid",
           "customer" => "cus_paid"
         }}
      )

      conn =
        conn
        |> session_as(attacker)
        |> get(~p"/checkout/success?session_id=cs_test_someoneelses")

      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "different account"
    end

    test "non-paid session redirects home with the generic 'something went wrong' flash",
         %{conn: conn} do
      user = user_fixture()

      StripeStub.expect(
        :retrieve_checkout_session,
        {:ok,
         %{
           "payment_status" => "unpaid",
           "client_reference_id" => "#{user.id}:1:explorer"
         }}
      )

      conn =
        conn
        |> session_as(user)
        |> get(~p"/checkout/success?session_id=cs_test_unpaid")

      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "Something went wrong"
    end
  end

  describe "GET /checkout/success — happy path" do
    test "paid session + pending_harness + matching user → mints harness, queues provision, redirects",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)

      StripeStub.expect(
        :retrieve_checkout_session,
        {:ok,
         %{
           "payment_status" => "paid",
           "client_reference_id" => "#{user.id}:#{org.id}:explorer",
           "subscription" => "sub_paid_finalize",
           "customer" => "cus_paid_finalize"
         }}
      )

      pending = %{"org_id" => org.id, "name" => "Civic Watch"}

      conn =
        conn
        |> session_as(user)
        |> Plug.Test.init_test_session(%{
          user_id: user.id,
          pending_harness: pending
        })
        |> get(~p"/checkout/success?session_id=cs_test_happy")

      assert redirected_to(conn) =~ "/workspace/harnesses/"
      assert Phoenix.Flash.get(conn.assigns.flash, :info) =~ "provisioning"

      # A harness landed in the org.
      [harness] = GBrain.Harnesses.list_for_org(org)
      assert harness.name == "Civic Watch"

      # And a ProvisionHarness Oban job was enqueued.
      jobs =
        GBrain.Repo.all(from(j in Oban.Job, where: j.worker == "GBrain.Workers.ProvisionHarness"))

      assert length(jobs) >= 1
    end

    test "replay (same subscription_id) → :already_provisioned redirect, no duplicate",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      h = harness_fixture(org)

      # Stamp the existing harness's entitlement so the controller's
      # get_brain_by_subscription lookup hits.
      {:ok, _} = GBrain.Harnesses.record_entitlement(h, "sub_replay", "explorer")

      StripeStub.expect(
        :retrieve_checkout_session,
        {:ok,
         %{
           "payment_status" => "paid",
           "client_reference_id" => "#{user.id}:#{org.id}:explorer",
           "subscription" => "sub_replay",
           "customer" => "cus_replay"
         }}
      )

      conn =
        conn
        |> session_as(user)
        |> get(~p"/checkout/success?session_id=cs_test_replay")

      assert redirected_to(conn) == ~p"/workspace/harnesses/#{h.id}/chats"

      # No new harness minted — still just the one.
      assert [_] = GBrain.Harnesses.list_for_org(org)
    end
  end

  describe "authorize_session_for/2" do
    alias GBrainWeb.Billing.CheckoutController

    test "rejects when no user is signed in" do
      session = %{"client_reference_id" => "1:2:plan_explorer"}
      assert CheckoutController.authorize_session_for(nil, session) == {:error, :unauthorized}
    end

    test "rejects when the session belongs to a different user" do
      session = %{"client_reference_id" => "99:2:plan_explorer"}

      assert CheckoutController.authorize_session_for(%{id: 1}, session) ==
               {:error, :unauthorized}
    end

    test "rejects on a malformed client_reference_id" do
      assert CheckoutController.authorize_session_for(%{id: 1}, %{}) ==
               {:error, :unauthorized}

      assert CheckoutController.authorize_session_for(%{id: 1}, %{
               "client_reference_id" => "garbage"
             }) == {:error, :unauthorized}
    end

    test "accepts when the user_id matches" do
      session = %{"client_reference_id" => "42:2:plan_explorer"}
      assert CheckoutController.authorize_session_for(%{id: 42}, session) == :ok
    end
  end
end
