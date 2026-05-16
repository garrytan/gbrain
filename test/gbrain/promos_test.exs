defmodule GBrain.PromosTest do
  use GBrain.DataCase, async: true

  alias GBrain.Promos
  alias GBrain.Promos.PromoLink

  import GBrain.TestHelpers

  describe "mint/1" do
    test "generates a unique URL-safe token and stores defaults" do
      assert {:ok, %PromoLink{} = link} =
               Promos.mint(%{"plan_id" => "bring-your-own-key", "trial_days" => 30})

      assert byte_size(link.token) >= 40, "token should be ~43 chars of base64url"
      assert link.token =~ ~r/^[A-Za-z0-9_-]+$/
      assert link.plan_id == "bring-your-own-key"
      assert link.redeemed_at == nil
      assert link.redeemed_by_user_id == nil
    end

    test "requires plan_id and trial_days" do
      assert {:error, cs} = Promos.mint(%{})
      errors = Keyword.keys(cs.errors)
      assert :plan_id in errors
      assert :trial_days in errors
    end

    test "rejects unreasonable trial_days" do
      assert {:error, cs} = Promos.mint(%{"plan_id" => "explorer", "trial_days" => 0})
      assert {_, _} = Keyword.fetch!(cs.errors, :trial_days)

      assert {:error, cs} = Promos.mint(%{"plan_id" => "explorer", "trial_days" => 1000})
      assert {_, _} = Keyword.fetch!(cs.errors, :trial_days)
    end

    test "successive mints produce different tokens" do
      {:ok, a} = Promos.mint(%{"plan_id" => "explorer", "trial_days" => 30})
      {:ok, b} = Promos.mint(%{"plan_id" => "explorer", "trial_days" => 30})
      refute a.token == b.token
    end
  end

  describe "get_by_token/1" do
    test "returns the row for a known token" do
      {:ok, link} = Promos.mint(%{"plan_id" => "explorer", "trial_days" => 30})
      assert %PromoLink{id: id} = Promos.get_by_token(link.token)
      assert id == link.id
    end

    test "nil for unknown or empty tokens" do
      assert Promos.get_by_token("not-a-token") == nil
      assert Promos.get_by_token("") == nil
      assert Promos.get_by_token(nil) == nil
    end
  end

  describe "mark_redeemed/2 — single-use semantics" do
    setup do
      {:ok, link} = Promos.mint(%{"plan_id" => "explorer", "trial_days" => 30})
      user = user_fixture()
      %{link: link, user: user}
    end

    test "first call sets redeemed_by + redeemed_at", %{link: link, user: user} do
      assert {:ok, claimed} = Promos.mark_redeemed(link, user)
      assert claimed.redeemed_by_user_id == user.id
      assert %DateTime{} = claimed.redeemed_at
    end

    test "second call by anyone returns :already_redeemed", %{link: link, user: user} do
      {:ok, _} = Promos.mark_redeemed(link, user)

      reloaded = Promos.get_by_token(link.token)

      other = user_fixture()
      assert {:already_redeemed, _} = Promos.mark_redeemed(reloaded, other)

      # Original redeemer is preserved.
      preserved = Promos.get_by_token(link.token)
      assert preserved.redeemed_by_user_id == user.id
    end

    test "race: a stale (unredeemed) struct after someone else claimed → :already_redeemed",
         %{link: link, user: user} do
      # User A loads the link (unredeemed in memory).
      stale = link

      # User B claims it first.
      other = user_fixture()
      {:ok, _} = Promos.mark_redeemed(stale, other)

      # User A submits — should NOT overwrite User B's claim.
      assert {:already_redeemed, refreshed} = Promos.mark_redeemed(stale, user)
      assert refreshed.redeemed_by_user_id == other.id
    end
  end
end
