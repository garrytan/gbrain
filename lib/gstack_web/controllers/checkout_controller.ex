defmodule GStackWeb.CheckoutController do
  @moduledoc """
  Stripe Checkout entry + success-page handler.

  V1 scope: this is a stub awaiting Phase 2 wiring. The plan-tier
  catalog and Stripe Price/Customer machinery still works
  (`GStack.Plans` + `GStack.Billing.Stripe.ensure_price/1`), but the
  brain-creation flow that takes a successful checkout and provisions
  a `Brain` + `BrainEntitlement` lives in the Phase 2 PR.
  """

  use GStackWeb, :controller

  alias GStack.{Accounts, Plans, Billing.Stripe}

  def create(conn, %{"plan" => plan_id} = _params) do
    user = get_session(conn, :user_id) |> load_user()

    case Plans.get(plan_id) do
      nil ->
        conn
        |> put_flash(:error, "Unknown plan tier.")
        |> redirect(to: ~p"/")

      plan ->
        with {:ok, price_id} <- Stripe.ensure_price(plan),
             {:ok, %{url: url}} <-
               Stripe.create_checkout_session(price_id,
                 success_url:
                   GStackWeb.Endpoint.url() <>
                     ~p"/checkout/success?session_id={CHECKOUT_SESSION_ID}",
                 cancel_url: GStackWeb.Endpoint.url() <> ~p"/",
                 client_reference_id: client_ref(conn, plan_id),
                 customer_email: user && user.email
               ) do
          redirect(conn, external: url)
        else
          {:error, reason} ->
            conn
            |> put_flash(:error, "Couldn't start checkout: #{inspect(reason)}")
            |> redirect(to: ~p"/")
        end
    end
  end

  def success(conn, %{"session_id" => _session_id}) do
    # Phase 2 will: retrieve session, create Brain + BrainEntitlement,
    # enqueue ProvisionWorker. For now: show a placeholder and bounce home.
    conn
    |> put_flash(:info, "Payment received. Brain provisioning is not yet wired in dev.")
    |> redirect(to: ~p"/")
  end

  def success(conn, _params) do
    conn
    |> put_flash(:error, "Missing checkout session.")
    |> redirect(to: ~p"/")
  end

  defp client_ref(conn, plan_id) do
    user_id = get_session(conn, :user_id) || ""
    "#{user_id}:#{plan_id}"
  end

  defp load_user(nil), do: nil
  defp load_user(id), do: Accounts.get_user(id)
end
