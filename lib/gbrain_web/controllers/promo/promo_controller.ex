defmodule GBrainWeb.Promo.PromoController do
  @moduledoc """
  Single-use promo-link redemption. Wraps the same provisioning flow
  that `mix gbrain.harness.provision` runs, as a per-person web URL.

      GET /promo/:token
        ├─ unknown / unredeemed-by-someone-else → 404
        ├─ already redeemed by THIS user        → redirect to their harness
        ├─ anonymous                            → /sign-in?return_to=/promo/:token
        └─ valid + signed in                    → provision a BYOK
                                                  comp harness, mark
                                                  redeemed, redirect

  Operators mint links via `mix gbrain.promo.mint` and hand the URLs
  to specific people. Tokens are 32 bytes of crypto.strong_rand_bytes,
  URL-encoded — same shape and entropy as our other capability
  tokens.
  """

  use GBrainWeb, :controller

  alias GBrain.{Harnesses, Orgs, Plans, Promos}
  alias GBrain.Harnesses.Harness
  alias GBrain.Promos.PromoLink
  alias GBrain.Repo
  alias GBrain.Workers.ProvisionHarness

  require Logger

  @doc "GET /promo/:token — redeem a comp link."
  def redeem(conn, %{"token" => token}) do
    case Promos.get_by_token(token) do
      nil ->
        not_found(conn)

      %PromoLink{} = link ->
        case conn.assigns[:current_user] do
          nil ->
            conn |> redirect(to: ~p"/sign-in?return_to=#{~p"/promo/#{token}"}")

          user ->
            handle_redemption(conn, user, link)
        end
    end
  end

  defp handle_redemption(conn, user, %PromoLink{redeemed_by_user_id: rb_id} = link)
       when not is_nil(rb_id) do
    if rb_id == user.id do
      # Same user revisits their own link — show them their harness.
      redirect_to_user_harness(conn, user)
    else
      # Link was claimed by someone else. We don't tell them who —
      # just refuse with a generic message so the token can't be used
      # to enumerate users.
      Logger.warning(
        "[promo] cross-user redemption attempt token=#{link.token} by user=#{user.id} (already claimed by #{rb_id})"
      )

      not_found(conn)
    end
  end

  defp handle_redemption(conn, user, %PromoLink{} = link) do
    with {:ok, claimed} <- claim(link, user),
         %{} = plan <- Plans.get(link.plan_id),
         {:ok, org} <- Orgs.ensure_default_for(user),
         {:ok, harness} <- insert_harness(org, user),
         {:ok, _ent} <-
           Harnesses.record_entitlement(
             harness,
             nil,
             plan.inference.threshold_cents,
             trial_ends_at: trial_end(claimed.trial_days),
             byok: claimed.byok
           ),
         {:ok, _job} <- ProvisionHarness.enqueue(harness) do
      Logger.info(
        "[promo] redeemed token=#{claimed.token} user=#{user.id} plan=#{claimed.plan_id} byok=#{claimed.byok} harness=#{harness.id}"
      )

      conn
      |> put_flash(:info, "Your brain is provisioning. Refresh in a minute.")
      |> redirect(to: ~p"/workspace/harnesses/#{harness.id}/chats")
    else
      {:already_redeemed, %PromoLink{redeemed_by_user_id: rb_id}} when rb_id == user.id ->
        # Race: another tab claimed it as us first. Same outcome.
        redirect_to_user_harness(conn, user)

      {:already_redeemed, _} ->
        # Race: somebody else claimed it between our load and our update.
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

    case Harnesses.list_for_org(org) do
      [%Harness{} = h | _] ->
        conn
        |> put_flash(:info, "You're already set up — picking up where you left off.")
        |> redirect(to: ~p"/workspace/harnesses/#{h.id}/chats")

      _ ->
        # User redeemed but somehow has no harness (provisioning row
        # failed mid-redemption?). Send them to the workspace where
        # they can see the state.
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
