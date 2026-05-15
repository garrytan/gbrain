defmodule GBrainWeb.Billing.PortalController do
  @moduledoc """
  Redirect a signed-in user to their Stripe Customer Portal. Plan
  upgrades + payment-method changes + cancellations all happen on
  Stripe's side; we don't model any of it in-app.

  Routes:
      GET /billing/portal     → show/2 (server-side redirect to Stripe)

  Signed-out / no-customer users get a flash and bounce back to the
  workspace home. The portal session itself is short-lived (Stripe's
  default ~24h) and tied to the customer id, so a leaked URL can't
  be used by a different user — same containment as a Checkout URL.
  """
  use GBrainWeb, :controller

  alias GBrain.{Customers, Billing.Stripe}

  def show(conn, _params) do
    user = conn.assigns[:current_user]

    cond do
      is_nil(user) ->
        conn
        |> put_flash(:error, "Sign in to manage billing.")
        |> redirect(to: ~p"/")

      customer = Customers.get_for_user(user) ->
        return_url = GBrainWeb.Endpoint.url() <> ~p"/workspace/account"

        case Stripe.create_billing_portal_session(customer.stripe_customer_id,
               return_url: return_url
             ) do
          {:ok, %{url: url}} ->
            redirect(conn, external: url)

          {:error, reason} ->
            require Logger
            Logger.warning("[billing/portal] couldn't create portal session: #{inspect(reason)}")

            conn
            |> put_flash(:error, "Couldn't open the billing portal. Try again in a minute.")
            |> redirect(to: ~p"/workspace/account")
        end

      true ->
        # User exists but has never paid — no Stripe customer yet.
        conn
        |> put_flash(
          :info,
          "You haven't started a subscription yet. Launch a harness from your workspace to set one up."
        )
        |> redirect(to: ~p"/workspace/account")
    end
  end
end
