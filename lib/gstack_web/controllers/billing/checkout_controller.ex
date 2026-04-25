defmodule GStackWeb.Billing.CheckoutController do
  @moduledoc """
  One-shot path from clicking an ability to a provisioning brain. The
  user makes no decisions about org name, brain name, or plan tier —
  we auto-derive everything and let them rename later.

  `/checkout/start?ability=<id>` (GET):
    1. Require sign-in (otherwise bounce to OAuth, which will return
       here after sign-in via the `ability` session hop)
    2. Auto-resolve the user's org via `Orgs.ensure_default_for/1`
    3. Auto-name the brain after the ability title; auto-pick the
       default plan tier (cheapest)
    4. Stash pending attrs in session
    5. Hand off to Stripe Checkout

  `/checkout/success` (GET, called by Stripe):
    Verify payment, create the Brain + BrainEntitlement, enqueue
    provisioning, redirect to the org dashboard.
  """

  use GStackWeb, :controller

  alias GStack.{Abilities, Accounts, Brains, Customers, Orgs, Plans, Billing.Stripe}

  def start(conn, params) do
    ability_id = params["ability"] || ""
    user = conn.assigns[:current_user]

    cond do
      is_nil(user) ->
        conn |> redirect(to: ~p"/auth/google?ability=#{ability_id}")

      ability_id == "" ->
        conn
        |> put_flash(:error, "Pick an ability first.")
        |> redirect(to: ~p"/")

      true ->
        case Abilities.get(ability_id) do
          nil ->
            conn
            |> put_flash(:error, "That ability doesn't exist.")
            |> redirect(to: ~p"/")

          ability ->
            begin_for_ability(conn, user, ability)
        end
    end
  end

  defp begin_for_ability(conn, user, ability) do
    {:ok, org} = Orgs.ensure_default_for(user)
    plan = Plans.default()

    pending = %{
      "org_id" => org.id,
      "name" => derive_brain_name(user),
      "plan_id" => plan.id,
      "ability_id" => ability.id
    }

    conn = put_session(conn, :pending_brain, pending)
    begin_checkout(conn, plan, user, org)
  end

  # The brain is the agent itself — long-lived, can take on multiple
  # abilities. Don't name it after the ability that triggered creation
  # (that's a *thing the brain does*, not what it *is*). Default to a
  # neutral, owner-flavored name; user can rename.
  defp derive_brain_name(user) do
    first = first_name(user) || "My"
    "#{first}'s brain"
  end

  defp first_name(%{name: name}) when is_binary(name) do
    case String.trim(name) do
      "" -> nil
      good -> good |> String.split() |> hd()
    end
  end

  defp first_name(%{email: email}) when is_binary(email) do
    case String.split(email, "@", parts: 2) do
      [local | _] ->
        case String.split(local, ~r/[._\-+]/, trim: true) do
          [] -> nil
          [first | _] -> String.capitalize(first)
        end

      _ ->
        nil
    end
  end

  defp first_name(_), do: nil

  defp begin_checkout(conn, plan, user, org) do
    with {:ok, price_id} <- Stripe.ensure_price(plan),
         {:ok, %{url: url}} <-
           Stripe.create_checkout_session(price_id,
             success_url:
               GStackWeb.Endpoint.url() <>
                 ~p"/checkout/success?session_id={CHECKOUT_SESSION_ID}",
             cancel_url: GStackWeb.Endpoint.url() <> ~p"/workspace",
             client_reference_id: "#{user.id}:#{org.id}:#{plan.id}",
             customer_email: user.email
           ) do
      redirect(conn, external: url)
    else
      {:error, reason} ->
        conn
        |> put_flash(:error, "Couldn't start checkout: #{inspect(reason)}")
        |> redirect(to: ~p"/workspace")
    end
  end

  def success(conn, %{"session_id" => session_id}) do
    pending = get_session(conn, :pending_brain) || %{}

    with {:ok, session} <- Stripe.retrieve_checkout_session(session_id),
         "paid" <- session["payment_status"],
         {:ok, brain, _entitlement, _org} <- finalize(session, pending) do
      {:ok, _job} = Brains.enqueue_provision(brain)

      conn
      |> delete_session(:pending_brain)
      |> put_flash(:info, "Your brain is provisioning. Refresh in a minute.")
      |> redirect(to: ~p"/workspace")
    else
      {:already_provisioned, _brain, _org} ->
        conn
        |> delete_session(:pending_brain)
        |> redirect(to: ~p"/workspace")

      _ ->
        conn
        |> put_flash(:error, "Something went wrong verifying your payment.")
        |> redirect(to: ~p"/")
    end
  end

  def success(conn, _params) do
    conn |> put_flash(:error, "Missing checkout session.") |> redirect(to: ~p"/")
  end

  # ── Internals ─────────────────────────────────────────────────────

  defp finalize(session, pending) do
    subscription_id = extract_subscription_id(session)
    customer_id = session["customer"]

    case Brains.get_brain_by_subscription(subscription_id) do
      %GStack.Brains.Brain{} = existing ->
        org = Orgs.get(existing.org_id)
        {:already_provisioned, existing, org}

      nil ->
        with {:ok, {user_id, _org_id_from_ref, _plan_id}} <-
               parse_client_ref(session["client_reference_id"]),
             user when not is_nil(user) <- Accounts.get_user(user_id),
             {:ok, _customer} <-
               if(customer_id, do: Customers.ensure_for_user(user, customer_id), else: {:ok, nil}),
             %{} = pending <- pending,
             org_id <- Map.get(pending, "org_id"),
             org when not is_nil(org) <- org_id && GStack.Repo.get(GStack.Orgs.Org, org_id),
             {:ok, brain} <- create_brain(org, pending),
             {:ok, entitlement} <- Brains.record_entitlement(brain, subscription_id) do
          {:ok, brain, entitlement, org}
        end
    end
  end

  defp create_brain(org, %{"name" => name}) do
    Brains.create(org, %{"name" => name})
  end

  defp create_brain(_, _), do: {:error, :missing_brain_attrs}

  defp parse_client_ref(ref) when is_binary(ref) do
    case String.split(ref, ":", parts: 3) do
      [user_id_str, org_id_str, plan_id] ->
        with {user_id, ""} <- Integer.parse(user_id_str),
             {org_id, ""} <- Integer.parse(org_id_str) do
          {:ok, {user_id, org_id, plan_id}}
        else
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
end
