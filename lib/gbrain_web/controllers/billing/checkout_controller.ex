defmodule GBrainWeb.Billing.CheckoutController do
  @moduledoc """
  Stripe Checkout entry points. The flow you're starting picks the
  URL; the URL picks the action. Each flow stashes its pending attrs
  in a session key named after the resource it'll create, so a user
  starting both in adjacent tabs can't accidentally collide them.

      GET /checkout/harness                 → harness/2
        Provision a blank agent (Harness). Linked from the org
        dashboard's "Launch Agent" tile.

      GET /checkout/brain                   → brain/2
        Provision a blank brain (Memory). Linked from the org
        dashboard's "Launch Brain" tile.

      GET /checkout/abilities/:ability_id   → ability/2
        Provision an agent pre-loaded with the named ability. Linked
        from /abilities/:id "Start" button.

      GET /checkout/success                 → success/2
        Stripe redirects here on agent (harness) payment success.

      GET /checkout/brain/success           → brain_success/2
        Stripe redirects here on brain (memory) payment success.

  Anonymous visits to any start action bounce through OAuth, which
  redirects back to the same URL after sign-in.
  """

  use GBrainWeb, :controller

  alias GBrain.{Abilities, Accounts, Harnesses, Memories, Customers, Orgs, Plans, Billing.Stripe}

  # ── Harness (agent) flow ─────────────────────────────────────────

  def harness(conn, _params) do
    case conn.assigns[:current_user] do
      nil ->
        conn |> redirect(to: ~p"/auth/google?return_to=#{~p"/checkout/harness"}")

      user ->
        begin_harness(conn, user, _ability = nil)
    end
  end

  def ability(conn, %{"ability_id" => ability_id}) do
    user = conn.assigns[:current_user]

    cond do
      is_nil(user) ->
        conn |> redirect(to: ~p"/auth/google?return_to=#{~p"/checkout/abilities/#{ability_id}"}")

      true ->
        case Abilities.get(ability_id) do
          nil ->
            conn
            |> put_flash(:error, "That ability doesn't exist.")
            |> redirect(to: ~p"/")

          ability ->
            begin_harness(conn, user, ability)
        end
    end
  end

  def success(conn, %{"session_id" => session_id}) do
    pending = get_session(conn, :pending_harness) || %{}
    current_user = conn.assigns[:current_user]

    with {:ok, session} <- Stripe.retrieve_checkout_session(session_id),
         "paid" <- session["payment_status"],
         :ok <- authorize_session_for(current_user, session),
         {:ok, harness, _entitlement, _org} <- finalize_harness(session, pending) do
      {:ok, _job} = GBrain.Workers.ProvisionHarness.enqueue(harness)

      conn
      |> delete_session(:pending_harness)
      |> put_flash(:info, "Your agent is provisioning. Refresh in a minute.")
      |> redirect(to: ~p"/workspace/harnesses/#{harness.id}/chat")
    else
      {:already_provisioned, harness, _org} ->
        conn
        |> delete_session(:pending_harness)
        |> redirect(to: ~p"/workspace/harnesses/#{harness.id}/chat")

      {:error, :unauthorized} ->
        conn
        |> put_flash(:error, "That checkout session belongs to a different account.")
        |> redirect(to: ~p"/")

      _ ->
        conn
        |> put_flash(:error, "Something went wrong verifying your payment.")
        |> redirect(to: ~p"/")
    end
  end

  def success(conn, _params) do
    conn |> put_flash(:error, "Missing checkout session.") |> redirect(to: ~p"/")
  end

  # ── Brain (memory) flow ──────────────────────────────────────────

  def brain(conn, _params) do
    case conn.assigns[:current_user] do
      nil ->
        conn |> redirect(to: ~p"/auth/google?return_to=#{~p"/checkout/brain"}")

      user ->
        begin_memory(conn, user)
    end
  end

  def brain_success(conn, %{"session_id" => session_id}) do
    pending = get_session(conn, :pending_memory) || %{}
    current_user = conn.assigns[:current_user]

    with {:ok, session} <- Stripe.retrieve_checkout_session(session_id),
         "paid" <- session["payment_status"],
         :ok <- authorize_session_for(current_user, session),
         {:ok, memory, _entitlement, _org} <- finalize_memory(session, pending) do
      {:ok, _job} = GBrain.Workers.ProvisionMemory.enqueue(memory)

      conn
      |> delete_session(:pending_memory)
      |> put_flash(:info, "Your brain is provisioning. Refresh in a minute.")
      |> redirect(to: ~p"/workspace/brains/#{memory.id}/pages")
    else
      {:already_provisioned, memory, _org} ->
        conn
        |> delete_session(:pending_memory)
        |> redirect(to: ~p"/workspace/brains/#{memory.id}/pages")

      {:error, :unauthorized} ->
        conn
        |> put_flash(:error, "That checkout session belongs to a different account.")
        |> redirect(to: ~p"/")

      _ ->
        conn
        |> put_flash(:error, "Something went wrong verifying your payment.")
        |> redirect(to: ~p"/")
    end
  end

  def brain_success(conn, _params) do
    conn |> put_flash(:error, "Missing checkout session.") |> redirect(to: ~p"/")
  end

  @doc false
  # The success URL carries the Stripe session_id in the query string
  # — meaning anyone who lands on it (link forwarded, browser history
  # leak) could trigger provisioning under the original purchaser's
  # account. Bind the URL to the signed-in user: the user_id baked
  # into client_reference_id at checkout-start must match whoever's
  # hitting /checkout/success.
  def authorize_session_for(nil, _session), do: {:error, :unauthorized}

  def authorize_session_for(%{id: current_user_id}, session) do
    case parse_client_ref(session["client_reference_id"]) do
      {:ok, {^current_user_id, _, _}} -> :ok
      _ -> {:error, :unauthorized}
    end
  end

  # ── Shared start logic ───────────────────────────────────────────

  defp begin_harness(conn, user, ability) do
    {:ok, org} = Orgs.ensure_default_for(user)
    plan = harness_plan()

    pending =
      %{
        "org_id" => org.id,
        "name" => derive_harness_name(user),
        "plan_id" => plan.id
      }
      |> maybe_put_ability(ability)

    conn
    |> put_session(:pending_harness, pending)
    |> begin_checkout(plan, user, org,
      success_path: ~p"/checkout/success?session_id={CHECKOUT_SESSION_ID}"
    )
  end

  defp begin_memory(conn, user) do
    {:ok, org} = Orgs.ensure_default_for(user)
    plan = memory_plan()

    pending = %{
      "org_id" => org.id,
      "name" => derive_memory_name(user),
      "plan_id" => plan.id
    }

    conn
    |> put_session(:pending_memory, pending)
    |> begin_checkout(plan, user, org,
      success_path: ~p"/checkout/brain/success?session_id={CHECKOUT_SESSION_ID}"
    )
  end

  defp maybe_put_ability(pending, nil), do: pending
  defp maybe_put_ability(pending, %{id: id}), do: Map.put(pending, "ability_id", id)

  defp begin_checkout(conn, plan, user, org, opts) do
    success_path = Keyword.fetch!(opts, :success_path)

    with {:ok, price_id} <- Stripe.ensure_price(plan),
         {:ok, %{url: url}} <-
           Stripe.create_checkout_session(price_id,
             success_url: GBrainWeb.Endpoint.url() <> success_path,
             cancel_url: GBrainWeb.Endpoint.url() <> ~p"/workspace",
             client_reference_id: "#{user.id}:#{org.id}:#{plan.id}",
             customer_email: user.email
           ) do
      redirect(conn, external: url)
    else
      {:error, reason} ->
        require Logger
        Logger.warning("[checkout] couldn't create stripe session: #{inspect(reason)}")

        conn
        |> put_flash(
          :error,
          "Couldn't start checkout. Try again — and if it keeps happening, get in touch."
        )
        |> redirect(to: ~p"/workspace")
    end
  end

  # The plan that drives harness provisioning. Hardcoded id so a future
  # cheaper plan in `priv/plans/` can't accidentally become the default.
  # See `Memories.plan_for/1` + `Harnesses.plan_for/1` for the
  # provision-side equivalents.
  defp harness_plan do
    case Plans.get("starter") do
      nil -> raise "starter plan missing — priv/plans/starter/plan.md should be present"
      plan -> plan
    end
  end

  defp memory_plan do
    case Plans.get("brain-starter") do
      nil ->
        raise "brain-starter plan missing — priv/plans/brain-starter/plan.md should be present"

      plan ->
        plan
    end
  end

  # A harness is the agent itself — long-lived, can take on multiple
  # abilities. Don't name it after the ability that triggered creation
  # (that's a *thing the harness does*, not what it *is*). Default to a
  # neutral, owner-flavored name; user can rename.
  defp derive_harness_name(user) do
    first = first_name(user) || "My"
    "#{first}'s agent"
  end

  defp derive_memory_name(user) do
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

  # ── Success-side helpers ─────────────────────────────────────────

  defp finalize_harness(session, pending) do
    subscription_id = extract_subscription_id(session)
    customer_id = session["customer"]

    case Harnesses.get_brain_by_subscription(subscription_id) do
      %GBrain.Harnesses.Harness{} = existing ->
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
             org when not is_nil(org) <- org_id && GBrain.Repo.get(GBrain.Orgs.Org, org_id),
             {:ok, harness} <- create_harness(org, pending, acting_user: user),
             {:ok, entitlement} <- Harnesses.record_entitlement(harness, subscription_id) do
          {:ok, harness, entitlement, org}
        end
    end
  end

  defp finalize_memory(session, pending) do
    subscription_id = extract_subscription_id(session)
    customer_id = session["customer"]

    case Memories.get_memory_by_subscription(subscription_id) do
      %GBrain.Memories.Memory{} = existing ->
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
             org when not is_nil(org) <- org_id && GBrain.Repo.get(GBrain.Orgs.Org, org_id),
             {:ok, memory} <- create_memory(org, pending),
             {:ok, entitlement} <- Memories.record_entitlement(memory, subscription_id) do
          {:ok, memory, entitlement, org}
        end
    end
  end

  defp create_harness(org, %{"name" => name}, opts) do
    Harnesses.create(org, %{"name" => name}, opts)
  end

  defp create_harness(_, _, _), do: {:error, :missing_harness_attrs}

  defp create_memory(org, %{"name" => name}) do
    Memories.create(org, %{"name" => name})
  end

  defp create_memory(_, _), do: {:error, :missing_memory_attrs}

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
