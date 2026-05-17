defmodule GBrainWeb.Promo.PromoController do
  @moduledoc """
  Single-use promo-link redemption. Wraps the same provisioning flow
  that `mix gbrain.harness.provision` runs, as a per-person web URL.

      GET  /gratis/:token  — interstitial. Explains the deal (plan
                            name, trial length, BYOK note, single-use
                            warning), shows the redeemer either a
                            "Sign in to claim" link (anonymous) or a
                            CSRF-protected POST button (signed-in).
                            Anonymous + idempotent so email scanners
                            (SafeLinks, Mimecast, Proofpoint) can
                            render the page without burning the
                            token.

      POST /gratis/:token  — the actual claim. Requires CSRF +
                            signed-in user. Atomic single-use
                            (`Promos.mark_redeemed/2`). Mints the
                            harness + entitlement + provision job.

  Operators mint tokens via `mix gbrain.promo.mint` (or the admin
  /admin/invites UI). Tokens are 32 bytes of crypto.strong_rand_bytes,
  URL-encoded — same shape and entropy as the email magic-link
  tokens this two-step pattern mirrors.
  """

  use GBrainWeb, :controller

  alias GBrain.{Harnesses, Orgs, Plans, Promos}
  alias GBrain.Harnesses.Harness
  alias GBrain.Promos.PromoLink
  alias GBrain.Repo
  alias GBrain.Workers.ProvisionHarness

  require Logger

  @doc """
  GET /gratis/:token — render the interstitial. Idempotent. Anonymous
  visit is OK (email scanner safe); the POST is what actually claims.
  """
  def show(conn, %{"token" => token}) do
    case Promos.get_by_token(token) do
      nil ->
        not_found(conn)

      %PromoLink{redeemed_by_user_id: rb_id} when not is_nil(rb_id) ->
        # Already claimed. Show their harness if it's the same user;
        # otherwise pretend the link doesn't exist (no user enumeration
        # via the token).
        case conn.assigns[:current_user] do
          %{id: ^rb_id} = user -> redirect_to_user_harness(conn, user)
          _ -> not_found(conn)
        end

      %PromoLink{} = link ->
        plan = Plans.get(link.plan_id)

        conn
        |> put_view(GBrainWeb.Promo.PromoHTML)
        |> assign(:link, link)
        |> assign(:plan, plan)
        |> assign(:current_user, conn.assigns[:current_user])
        |> assign(:page_title, "Claim your brain")
        |> render(:show, layout: false)
    end
  end

  @doc """
  POST /gratis/:token — actually claim the link. CSRF-protected by the
  default `:protect_from_forgery` plug. Anonymous → bounce to
  /sign-in with return_to back to the GET interstitial.
  """
  def confirm(conn, %{"token" => token}) do
    case Promos.get_by_token(token) do
      nil ->
        not_found(conn)

      %PromoLink{} = link ->
        case conn.assigns[:current_user] do
          nil ->
            conn |> redirect(to: ~p"/sign-in?return_to=#{~p"/gratis/#{token}"}")

          user ->
            handle_redemption(conn, user, link)
        end
    end
  end

  @doc """
  GET /promo/:token — legacy path before the 2026-05-16 rename. 301 to
  the canonical /gratis/:token so old email links keep working.
  """
  def legacy_redirect(conn, %{"token" => token}) do
    conn
    |> put_status(:moved_permanently)
    |> redirect(to: ~p"/gratis/#{token}")
  end

  defp handle_redemption(conn, user, %PromoLink{redeemed_by_user_id: rb_id} = link)
       when not is_nil(rb_id) do
    if rb_id == user.id do
      redirect_to_user_harness(conn, user)
    else
      Logger.warning(
        "[promo] cross-user redemption attempt token=#{link.token} by user=#{user.id} (already claimed by #{rb_id})"
      )

      not_found(conn)
    end
  end

  defp handle_redemption(conn, user, %PromoLink{} = link) do
    with {:ok, claimed} <- claim(link, user),
         %{} <- Plans.get(link.plan_id),
         {:ok, org} <- Orgs.ensure_default_for(user),
         {:ok, harness} <- insert_harness(org, user),
         {:ok, _ent} <-
           Harnesses.record_entitlement(
             harness,
             nil,
             claimed.plan_id,
             trial_ends_at: trial_end(claimed.trial_days)
           ),
         {:ok, _job} <- ProvisionHarness.enqueue(harness) do
      Logger.info(
        "[promo] redeemed token=#{claimed.token} user=#{user.id} plan=#{claimed.plan_id} harness=#{harness.id}"
      )

      conn
      |> put_flash(:info, "Your brain is provisioning. Refresh in a minute.")
      |> redirect(to: ~p"/workspace/harnesses/#{harness.id}/chats")
    else
      {:already_redeemed, %PromoLink{redeemed_by_user_id: rb_id}} when rb_id == user.id ->
        redirect_to_user_harness(conn, user)

      {:already_redeemed, _} ->
        not_found(conn)

      nil ->
        Logger.warning("[promo] unknown plan id for promo token=#{link.token}")

        conn
        |> put_flash(:error, "That promo's plan isn't available right now.")
        |> redirect(to: ~p"/workspace")

      {:error, reason} ->
        Logger.error(
          "[promo] redemption failed user=#{user.id} token=#{link.token} reason=#{inspect(reason)}"
        )

        conn
        |> put_flash(:error, "Something went wrong setting up your brain. Try again?")
        |> redirect(to: ~p"/workspace")
    end
  end

  defp claim(%PromoLink{} = link, user) do
    case Promos.mark_redeemed(link, user) do
      {:ok, claimed} -> {:ok, claimed}
      {:already_redeemed, _} = al -> al
    end
  end

  defp redirect_to_user_harness(conn, user) do
    {:ok, org} = Orgs.ensure_default_for(user)

    # Most recent harness wins. The promo flow used to pick the
    # alphabetical-first brain in the org (`Harnesses.list_for_org`
    # default order), which let a duplicate POST after a BYOK
    # redemption drop the user into whatever older platform-key
    # brain happened to sort first — the BYOK gate then saw the
    # wrong harness and let the user through to chat.
    case Harnesses.most_recent_for_org(org) do
      %Harness{} = harness ->
        conn
        |> put_flash(:info, "You're already set up. Picking up where you left off.")
        |> redirect(to: ~p"/workspace/harnesses/#{harness.id}/chats")

      nil ->
        conn
        |> put_flash(:info, "Your brain is provisioning. Refresh in a minute.")
        |> redirect(to: ~p"/workspace")
    end
  end

  defp insert_harness(%Orgs.Org{id: org_id}, user) do
    %{"org_id" => org_id, "name" => default_name(user)}
    |> Harness.create_changeset()
    |> Repo.insert()
  end

  defp default_name(%{name: name}) when is_binary(name) and name != "" do
    first =
      name
      |> String.trim()
      |> String.split()
      |> List.first()

    "#{first}'s brain"
  end

  defp default_name(%{email: email}) when is_binary(email) do
    "#{email |> String.split("@") |> List.first() |> String.capitalize()}'s brain"
  end

  defp default_name(_), do: "My brain"

  defp trial_end(days) do
    DateTime.utc_now()
    |> DateTime.add(days * 24 * 60 * 60, :second)
    |> DateTime.truncate(:microsecond)
  end

  defp not_found(conn) do
    conn
    |> put_status(:not_found)
    |> put_view(GBrainWeb.ErrorHTML)
    |> render(:"404")
  end
end
