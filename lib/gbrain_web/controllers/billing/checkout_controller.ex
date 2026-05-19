defmodule GBrainWeb.Billing.CheckoutController do
  @moduledoc """
  Stripe Checkout entry points. The flow you're starting picks the
  URL; the URL picks the action. Each flow stashes its pending attrs
  in a session key named after the resource it'll create, so a user
  starting both in adjacent tabs can't accidentally collide them.

      GET /checkout/harness                 → harness/2
        Provision a blank agent (Harness). Linked from the org
        dashboard's "Launch Agent" tile.

      GET /checkout/abilities/:ability_id   → ability/2
        Provision an agent pre-loaded with the named ability. Linked
        from /abilities/:id "Start" button.

      GET /checkout/success                 → success/2
        Stripe redirects here on agent (harness) payment success.

  Anonymous visits to any start action bounce through OAuth, which
  redirects back to the same URL after sign-in.
  """

  use GBrainWeb, :controller

  require Logger

  alias GBrain.{Accounts, Harnesses, Customers, Orgs, Plans}
  alias GBrainWeb.Emails.HarnessProvisionedEmail

  # Stripe client is looked up at runtime so tests can swap in a stub
  # without HTTP. Defaults to the real `GBrain.Billing.Stripe` module.
  defp stripe, do: Application.get_env(:gbrain, :stripe_module, GBrain.Billing.Stripe)

  # ── Harness (agent) flow ─────────────────────────────────────────

  @doc """
  GET /checkout/harness — render the tier picker. Anonymous visitors
  get bounced through sign-in and back; signed-in visitors see three
  plan cards and pick one. Picking a card POSTs to this same path
  (see `harness_start/2`), which starts Stripe Checkout.
  """
  def harness(conn, _params) do
    case conn.assigns[:current_user] do
      nil ->
        conn |> redirect(to: ~p"/sign-in?return_to=#{~p"/checkout/harness"}")

      _user ->
        conn
        |> assign(:plan, Plans.default())
        |> assign(:page_title, "New brain")
        |> put_view(GBrainWeb.Billing.CheckoutHTML)
        |> render(:harness_confirm)
    end
  end

  @doc """
  GET /checkout/harness/:plan_id — start Stripe Checkout for the chosen
  plan. Validates the plan_id against the catalog (so the URL can't be
  used to start checkout for an arbitrary id) and hands off to
  `begin_harness/3`.
  """
  def harness_start(conn, %{"plan_id" => plan_id}) when is_binary(plan_id) do
    user = conn.assigns[:current_user]

    cond do
      is_nil(user) ->
        conn |> redirect(to: ~p"/sign-in?return_to=#{~p"/checkout/harness/#{plan_id}"}")

      plan = Plans.get(plan_id) ->
        begin_harness(conn, user, plan)

      true ->
        conn
        |> put_flash(:error, "That plan doesn't exist.")
        |> redirect(to: ~p"/checkout/harness")
    end
  end

  def success(conn, %{"session_id" => session_id}) do
    pending = get_session(conn, :pending_harness) || %{}
    current_user = conn.assigns[:current_user]

    with {:ok, session} <- stripe().retrieve_checkout_session(session_id),
         "paid" <- session["payment_status"],
         :ok <- authorize_session_for(current_user, session),
         {:ok, harness, _entitlement, _org} <- finalize_harness(session, pending) do
      {:ok, _job} = GBrain.Workers.ProvisionHarness.enqueue(harness)
      send_provisioned_email(conn, current_user, harness)

      conn
      |> delete_session(:pending_harness)
      |> put_flash(:info, "Your agent is provisioning. Refresh in a minute.")
      |> redirect(to: ~p"/workspace/harnesses/#{harness.id}/chats")
    else
      {:already_provisioned, harness, _org} ->
        conn
        |> delete_session(:pending_harness)
        |> redirect(to: ~p"/workspace/harnesses/#{harness.id}/chats")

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

  # ── Credit-pack flow ─────────────────────────────────────────────

  @doc """
  POST /checkout/credit-pack — start a one-time Stripe Checkout for a
  `$100` credit pack. The user's default org gets the credit on
  payment_intent.succeeded (handled by the Stripe webhook). Customer
  is bounced to sign-in if anonymous.

  Success URL bounces them back to the workspace; cancel goes to
  workspace as well. The deposit happens via webhook, not via the
  success-redirect handler — same idempotency pattern as subscription
  invoices.
  """
  def credit_pack(conn, _params) do
    case conn.assigns[:current_user] do
      nil ->
        conn |> redirect(to: ~p"/sign-in?return_to=#{~p"/checkout/credit-pack"}")

      user ->
        {:ok, org} = Orgs.ensure_default_for(user)

        case stripe().create_credit_pack_checkout_session(org.id,
               success_url: GBrainWeb.Endpoint.url() <> ~p"/workspace?credits_added=1",
               cancel_url: GBrainWeb.Endpoint.url() <> ~p"/workspace",
               customer_email: user.email
             ) do
          {:ok, %{url: url}} ->
            redirect(conn, external: url)

          {:error, reason} ->
            Logger.warning("[checkout/credit-pack] couldn't start: #{inspect(reason)}")

            conn
            |> put_flash(
              :error,
              "Couldn't start the credit purchase. Try again — and if it keeps happening, get in touch."
            )
            |> redirect(to: ~p"/workspace")
        end
    end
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

  defp begin_harness(conn, user, plan) do
    {:ok, org} = Orgs.ensure_default_for(user)

    pending = %{
      "org_id" => org.id,
      "name" => derive_harness_name(user),
      "plan_id" => plan.id
    }

    conn
    |> put_session(:pending_harness, pending)
    |> begin_checkout(plan, user, org,
      success_path: ~p"/checkout/success?session_id={CHECKOUT_SESSION_ID}"
    )
  end

  defp begin_checkout(conn, plan, user, org, opts) do
    success_path = Keyword.fetch!(opts, :success_path)

    with {:ok, price_id} <- stripe().ensure_price(plan),
         {:ok, %{url: url}} <-
           stripe().create_checkout_session(price_id,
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

  # A harness is the agent itself — long-lived, can take on multiple
  # abilities. Don't name it after the ability that triggered creation
  # (that's a *thing the harness does*, not what it *is*). Default to a
  # neutral, owner-flavored name; user can rename.
  defp derive_harness_name(user) do
    first = first_name(user) || "My"
    "#{first}'s agent"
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

  # Customer-facing "your agent is spinning up" email, CC'd to staff
  # for revenue visibility. Fire-and-forget — never block the redirect
  # on email delivery. Resend / Finch failures land in the log.
  defp send_provisioned_email(conn, %{email: email} = _user, harness)
       when is_binary(email) do
    workspace_url = url(conn, ~p"/workspace/harnesses/#{harness.id}/chats")

    Task.start(fn ->
      case email
           |> HarnessProvisionedEmail.build(%{
             harness_name: harness.name,
             workspace_url: workspace_url
           })
           |> GBrain.Mailer.deliver() do
        {:ok, _} ->
          :ok

        {:error, reason} ->
          Logger.error(
            "[billing] provisioned-email delivery failed " <>
              "(harness=#{harness.id}, to=#{email}): #{inspect(reason)}"
          )
      end
    end)
  end

  defp send_provisioned_email(_conn, _user, _harness), do: :ok

  defp finalize_harness(session, pending) do
    subscription_id = extract_subscription_id(session)
    customer_id = session["customer"]

    case Harnesses.get_brain_by_subscription(subscription_id) do
      %GBrain.Harnesses.Harness{} = existing ->
        org = Orgs.get(existing.org_id)
        {:already_provisioned, existing, org}

      nil ->
        with {:ok, {user_id, _org_id_from_ref, plan_id}} <-
               parse_client_ref(session["client_reference_id"]),
             user when not is_nil(user) <- Accounts.get_user(user_id),
             {:ok, _customer} <-
               if(customer_id, do: Customers.ensure_for_user(user, customer_id), else: {:ok, nil}),
             %{} = pending <- pending,
             org_id <- Map.get(pending, "org_id"),
             org when not is_nil(org) <- org_id && GBrain.Repo.get(GBrain.Orgs.Org, org_id),
             {:ok, harness} <- create_harness(org, pending, acting_user: user),
             {:ok, entitlement} <-
               Harnesses.record_entitlement(harness, subscription_id, plan_id) do
          {:ok, harness, entitlement, org}
        end
    end
  end

  defp create_harness(org, %{"name" => name}, opts) do
    Harnesses.create(org, %{"name" => name}, opts)
  end

  defp create_harness(_, _, _), do: {:error, :missing_harness_attrs}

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
