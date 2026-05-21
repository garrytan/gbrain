defmodule GBrain.Inference.OpenAI.KeysTest do
  @moduledoc """
  Parallel of `GBrain.Inference.Anthropic.KeysTest` against the
  per-vendor OpenAI module. Per the `feedback_per_agent_tables`
  rule the modules stay parallel rather than collapsed behind a
  polymorphic abstraction — duplicating the test surface is the
  same trade.

  Pins the same contract:
    - set_customer_key inserts with custodian_org_id, fans out to
      BYOK harnesses only, ignores non-BYOK ones
    - attach_for_plan picks :customer for BYOK / :platform otherwise
      and refuses to fall through to platform on nil plan
    - resolve_attachment returns the platform row for non-BYOK
      brains, the customer row for BYOK
    - soft_delete refuses to delete the platform row
  """

  use GBrain.DataCase, async: true

  alias GBrain.Inference.OpenAI.{Key, HarnessKey, Keys}
  alias GBrain.Harnesses
  alias GBrain.Repo
  import Ecto.Query

  import GBrain.TestHelpers

  defp valid_validator, do: fn _key -> :ok end

  defp byok!(harness) do
    {:ok, _ent} = Harnesses.record_entitlement(harness, nil, "bring-your-own-key")
    harness
  end

  describe "set_customer_key/3" do
    test "rejects an empty key without hitting the validator" do
      payor = user_fixture()
      _org = org_fixture(creator: payor)

      assert {:error, :empty_key} =
               Keys.set_customer_key(payor, "   ", validator: valid_validator())
    end

    test "errors when the validator rejects" do
      payor = user_fixture()
      _org = org_fixture(creator: payor)

      assert {:error, :invalid_key} =
               Keys.set_customer_key(payor, "sk-bad",
                 validator: fn _ -> {:error, :invalid_key} end
               )

      # No customer keys landed (the platform row stays).
      assert Repo.aggregate(Key.customers_query(), :count, :id) == 0
    end

    test "errors when the user has no org" do
      orphan = user_fixture()

      assert {:error, :no_org} =
               Keys.set_customer_key(orphan, "sk-proj-test", validator: valid_validator())
    end

    test "inserts a key, hashes it, fans out to every BYOK harness in the org" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h1 = byok!(harness_fixture(org))
      h2 = byok!(harness_fixture(org))

      assert {:ok, key} =
               Keys.set_customer_key(payor, "sk-proj-paid-AAAA", validator: valid_validator())

      assert key.custodian_org_id == org.id
      assert key.added_by_user_id == payor.id
      assert key.key_hint == "…AAAA"
      assert key.key_hash == :crypto.hash(:sha256, "sk-proj-paid-AAAA")
      assert is_nil(key.deleted_at)

      assert Key.customer?(key)
      refute Key.platform?(key)

      attachments =
        from(ha in HarnessKey, where: ha.openai_key_id == ^key.id)
        |> Repo.all()
        |> Enum.map(& &1.harness_id)
        |> Enum.sort()

      assert attachments == Enum.sort([h1.id, h2.id])
    end

    test "does NOT fan out to platform-billed (non-BYOK) harnesses" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h_byok = byok!(harness_fixture(org))
      h_explorer = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(h_explorer, "sub_e", "explorer")

      {:ok, key} =
        Keys.set_customer_key(payor, "sk-proj-paid-AAAA", validator: valid_validator())

      assert Keys.resolve_for_harness(h_byok.id).id == key.id

      explorer_attach =
        Repo.get_by(HarnessKey, harness_id: h_explorer.id) |> Repo.preload(:openai_key)

      assert Key.platform?(explorer_attach.openai_key)
    end

    test "rotation: soft-deletes prior + reattaches the new key" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = byok!(harness_fixture(org))

      {:ok, old} = Keys.set_customer_key(payor, "sk-proj-old-AAAA", validator: valid_validator())
      {:ok, new} = Keys.set_customer_key(payor, "sk-proj-new-BBBB", validator: valid_validator())

      refute old.id == new.id

      reloaded_old = Repo.get(Key, old.id)
      assert reloaded_old.deleted_at != nil

      attached = Keys.resolve_for_harness(h.id)
      assert attached.id == new.id
      assert attached.key_hint == "…BBBB"
    end
  end

  describe "resolve_for_harness/1" do
    test "returns nil when no customer key is attached" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = harness_fixture(org)

      assert is_nil(Keys.resolve_for_harness(h.id))
    end

    test "returns the attached customer key when present" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = byok!(harness_fixture(org))

      {:ok, key} = Keys.set_customer_key(payor, "sk-proj-pa-AAAA", validator: valid_validator())

      attached = Keys.resolve_for_harness(h.id)
      assert attached.id == key.id
    end

    test "filters out the platform row (Explorer brain → nil)" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(h, "sub_e", "explorer")

      assert is_nil(Keys.resolve_for_harness(h.id))
    end

    test "filters out soft-deleted keys" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = byok!(harness_fixture(org))

      {:ok, key} = Keys.set_customer_key(payor, "sk-proj-pa-AAAA", validator: valid_validator())
      {:ok, _} = Keys.soft_delete(key)

      assert is_nil(Keys.resolve_for_harness(h.id))
    end
  end

  describe "resolve_attachment/1" do
    test "returns the attachment with key preloaded — platform" do
      org = org_fixture()
      h = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(h, "sub_e", "explorer")

      attachment = Keys.resolve_attachment(h.id)
      assert attachment
      assert Key.platform?(attachment.openai_key)
    end

    test "returns the attachment with key preloaded — customer" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      {:ok, key} = Keys.set_customer_key(payor, "sk-proj-XX", validator: valid_validator())
      h = byok!(harness_fixture(org))

      attachment = Keys.resolve_attachment(h.id)
      assert attachment
      assert attachment.openai_key.id == key.id
      assert Key.customer?(attachment.openai_key)
    end

    test "nil when no attachment exists" do
      org = org_fixture()
      h = harness_fixture(org)
      assert is_nil(Keys.resolve_attachment(h.id))
    end
  end

  describe "soft_delete/1" do
    test "refuses to delete the platform row" do
      assert {:error, :cannot_delete_platform_key} = Keys.soft_delete(Key.platform())
    end

    test "marks customer key deleted and removes every customer attachment" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h1 = byok!(harness_fixture(org))
      h2 = byok!(harness_fixture(org))

      {:ok, key} = Keys.set_customer_key(payor, "sk-proj-pa-AAAA", validator: valid_validator())

      assert {:ok, _} = Keys.soft_delete(key)

      assert is_nil(Keys.resolve_for_harness(h1.id))
      assert is_nil(Keys.resolve_for_harness(h2.id))

      customer_count =
        from(ha in HarnessKey,
          join: k in Key,
          on: k.id == ha.openai_key_id,
          where: not is_nil(k.custodian_org_id)
        )
        |> Repo.aggregate(:count)

      assert customer_count == 0
      assert Repo.get(Key, key.id).deleted_at != nil
    end
  end

  describe "attach_for_plan/2" do
    test "BYOK plan + org has customer key → :customer attachment" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      {:ok, key} = Keys.set_customer_key(payor, "sk-proj-pa-AAAA", validator: valid_validator())

      h = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(h, nil, "bring-your-own-key")

      attachment = Keys.resolve_attachment(h.id)
      assert attachment.openai_key.id == key.id
      assert Key.customer?(attachment.openai_key)
    end

    test "BYOK plan + no customer key → no attachment" do
      org = org_fixture()
      h = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(h, nil, "bring-your-own-key")

      assert is_nil(Keys.resolve_attachment(h.id))
    end

    test "platform plan → :platform attachment (regardless of customer key)" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      {:ok, _} = Keys.set_customer_key(payor, "sk-proj-pa-AAAA", validator: valid_validator())

      h = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(h, "sub_e", "explorer")

      attachment = Keys.resolve_attachment(h.id)
      assert Key.platform?(attachment.openai_key)
    end

    test "nil plan does NOT fall through to platform (defensive)" do
      org = org_fixture()
      h = harness_fixture(org)

      :ok = Keys.attach_for_plan(h, nil)

      assert is_nil(Keys.resolve_attachment(h.id))
    end

    test "idempotent — re-calling record_entitlement leaves the attachment alone" do
      org = org_fixture()
      h = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(h, "sub_e", "explorer")
      first = Keys.resolve_attachment(h.id)

      {:ok, _} = Harnesses.record_entitlement(h, "sub_e", "explorer")
      second = Keys.resolve_attachment(h.id)

      assert first.attached_at == second.attached_at
    end
  end

  describe "list_active_for_user/1 + list_active_for_org/1 + count_active/0" do
    test "list_active_for_user returns this user's customer keys, newest first" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      _h = byok!(harness_fixture(org))

      {:ok, _old} = Keys.set_customer_key(payor, "sk-proj-1-AAAA", validator: valid_validator())

      {:ok, latest} =
        Keys.set_customer_key(payor, "sk-proj-2-BBBB", validator: valid_validator())

      # Rotation soft-deleted the old, so only the latest is active.
      assert [active] = Keys.list_active_for_user(payor)
      assert active.id == latest.id

      assert [_] = Keys.list_active_for_org(org)
    end

    test "other orgs' keys are invisible" do
      payor_a = user_fixture()
      payor_b = user_fixture()
      _org_a = org_fixture(creator: payor_a)
      _org_b = org_fixture(creator: payor_b)

      {:ok, _} =
        Keys.set_customer_key(payor_a, "sk-proj-AAA-CCCC", validator: valid_validator())

      assert [_] = Keys.list_active_for_user(payor_a)
      assert [] = Keys.list_active_for_user(payor_b)
    end

    test "count_active counts customer keys only (platform row excluded)" do
      # Baseline: 0 customer keys.
      assert Keys.count_active() == 0

      payor = user_fixture()
      _org = org_fixture(creator: payor)
      {:ok, _} = Keys.set_customer_key(payor, "sk-proj-AAAA", validator: valid_validator())

      assert Keys.count_active() == 1
    end
  end

  describe "attached?/1" do
    test "true when an active customer key is attached" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = byok!(harness_fixture(org))

      {:ok, _} = Keys.set_customer_key(payor, "sk-proj-tr-AAAA", validator: valid_validator())

      assert Keys.attached?(h.id)
    end

    test "false on a platform-billed brain (its attachment is the platform row)" do
      org = org_fixture()
      h = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(h, "sub_e", "explorer")

      refute Keys.attached?(h.id)
    end

    test "false when no attachment exists" do
      org = org_fixture()
      h = harness_fixture(org)
      refute Keys.attached?(h.id)
    end
  end
end
