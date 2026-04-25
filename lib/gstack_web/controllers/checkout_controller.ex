defmodule GStackWeb.CheckoutController do
  @moduledoc """
  Creates a Stripe Checkout Session and redirects the user to Stripe's
  hosted payment page. On success, retrieves the completed session,
  creates a tenant (the entitlement), and redirects to the brain page.
  """

  use GStackWeb, :controller

  alias GStack.{Accounts, Plans, Tenants, Billing.Stripe}
  alias GStackWeb.Plugs.CurrentTenant

  def create(conn, %{"brain" => brain_id} = params) do
    ability = params["ability"] || ""
    user = get_session(conn, :user_id) |> load_user()

    case Plans.get(brain_id) do
      nil ->
        conn
        |> put_flash(:error, "Unknown plan tier.")
        |> redirect(to: ~p"/")

      brain ->
        with {:ok, price_id} <- Stripe.ensure_price(brain),
             {:ok, %{url: url}} <-
               Stripe.create_checkout_session(price_id,
                 success_url:
                   GStackWeb.Endpoint.url() <>
                     ~p"/checkout/success?session_id={CHECKOUT_SESSION_ID}",
                 cancel_url: GStackWeb.Endpoint.url() <> cancel_url(ability),
                 client_reference_id: client_ref(conn, ability, brain_id),
                 customer_email: user && user.email
               ) do
          redirect(conn, external: url)
        else
          {:error, reason} ->
            conn
            |> put_flash(:error, "Couldn't start checkout: #{reason}")
            |> redirect(to: cancel_url(ability))
        end
    end
  end

  def success(conn, %{"session_id" => session_id}) do
    with {:ok, session} <- Stripe.retrieve_checkout_session(session_id),
         "paid" <- session["payment_status"],
         {:ok, {user_id, ability, brain_id}} <- parse_client_ref(session["client_reference_id"]) do
      subscription_id = extract_subscription_id(session)

      case Tenants.get_by_stripe_subscription(subscription_id) do
        %Tenants.Tenant{} = existing ->
          conn
          |> CurrentTenant.put_current_tenant(existing)
          |> redirect(to: ~p"/brain/#{existing.slug}")

        nil ->
          case Tenants.create_from_checkout(%{
                 user_id: user_id,
                 ability: ability,
                 plan_id: brain_id,
                 stripe_subscription_id: subscription_id,
                 stripe_customer_id: session["customer"]
               }) do
            {:ok, tenant} ->
              conn
              |> CurrentTenant.put_current_tenant(tenant)
              |> redirect(to: ~p"/brain/#{tenant.slug}")

            {:error, _changeset} ->
              conn
              |> put_flash(:error, "Something went wrong creating your brain.")
              |> redirect(to: ~p"/")
          end
      end
    else
      _ ->
        conn
        |> put_flash(:error, "Something went wrong verifying your payment.")
        |> redirect(to: ~p"/")
    end
  end

  def success(conn, _params) do
    conn
    |> put_flash(:error, "Missing checkout session.")
    |> redirect(to: ~p"/")
  end

  defp cancel_url(""), do: ~p"/"
  defp cancel_url(ability), do: ~p"/abilities/#{ability}/setup"

  defp client_ref(conn, ability, brain_id) do
    user_id = get_session(conn, :user_id) || ""
    "#{user_id}:#{ability}:#{brain_id}"
  end

  defp parse_client_ref(ref) when is_binary(ref) do
    case String.split(ref, ":", parts: 3) do
      [user_id_str, ability, brain_id] ->
        case Integer.parse(user_id_str) do
          {user_id, ""} -> {:ok, {user_id, ability, brain_id}}
          _ -> {:error, :invalid_ref}
        end

      _ ->
        {:error, :invalid_ref}
    end
  end

  defp parse_client_ref(_), do: {:error, :invalid_ref}

  defp extract_subscription_id(%{"subscription" => sub}) when is_binary(sub), do: sub
  defp extract_subscription_id(%{"subscription" => %{"id" => id}}), do: id
  defp extract_subscription_id(_), do: nil

  defp load_user(nil), do: nil
  defp load_user(id), do: Accounts.get_user(id)
end
