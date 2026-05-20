defmodule GBrain.Inference.Anthropic.KeysTest do
  @moduledoc """
  Pins the custodian-key model end to end:

    * `set_customer_key` inserts a key with `custodian_org_id` set,
      soft-deletes prior keys, and fans out a `:customer` attachment
      to every BYOK harness in the org (NOT to platform-billed brains).
    * `attach_for_plan` inserts the right attachment kind based on
      plan: customer key for BYOK, platform key for platform plans.
    * `resolve_attachment` returns the row with the key preloaded.
    * Platform rows (custodian_org_id IS NULL) are excluded from every
      list / count helper.

  Per docs/plans/explicit-inference-attachments.md.
  """

  use GBrain.DataCase, async: true

  alias GBrain.Inference.Anthropic.{Key, HarnessKey, Keys}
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

      # No customer keys landed (the platform row is unaffected).
      assert Repo.aggregate(Key.customers_query(), :count, :id) == 0
    end

    test "errors when the user has no org" do
      orphan = user_fixture()

      assert {:error, :no_org} =
               Keys.set_customer_key(orphan, "sk-ant-test", validator: valid_validator())
    end

    test "inserts a key, hashes it, and fans out to every BYOK harness in the org" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h1 = byok!(harness_fixture(org))
      h2 = byok!(harness_fixture(org))

      assert {:ok, key} =
               Keys.set_customer_key(payor, "sk-ant-paid-AAAA", validator: valid_validator())

      assert key.custodian_org_id == org.id
      assert key.added_by_user_id == payor.id
      assert key.key_hint == "…AAAA"
      assert key.key_hash == :crypto.hash(:sha256, "sk-ant-paid-AAAA")
      assert is_nil(key.deleted_at)

      assert Key.customer?(key)
      refute Key.platform?(key)

      attachments =
        from(ha in HarnessKey, where: ha.anthropic_key_id == ^key.id)
        |> Repo.all()
        |> Enum.map(& &1.harness_id)
        |> Enum.sort()

      assert attachments == Enum.sort([h1.id, h2.id])
    end

    test "does NOT fan out to platform-billed (non-BYOK) harnesses" do
      # Critical: adding a customer key to an org with mixed plans must
      # NOT silently flip Explorer brains to bill the customer.
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h_byok = byok!(harness_fixture(org))
      h_explorer = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(h_explorer, "sub_e", "explorer")

      {:ok, key} =
        Keys.set_customer_key(payor, "sk-ant-paid-AAAA", validator: valid_validator())

      # BYOK brain got the customer attachment.
      assert Keys.resolve_for_harness(h_byok.id).id == key.id

      # Explorer brain kept its :platform attachment.
      explorer_attach =
        Repo.get_by(HarnessKey, harness_id: h_explorer.id)
        |> Repo.preload(:anthropic_key)

      assert Key.platform?(explorer_attach.anthropic_key)
    end

    test "rotation: soft-deletes prior + reattaches the new key" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = byok!(harness_fixture(org))

      {:ok, old} = Keys.set_customer_key(payor, "sk-ant-old-AAAA", validator: valid_validator())
      {:ok, new} = Keys.set_customer_key(payor, "sk-ant-new-BBBB", validator: valid_validator())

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

      {:ok, key} = Keys.set_customer_key(payor, "sk-ant-pa-AAAA", validator: valid_validator())

      attached = Keys.resolve_for_harness(h.id)
      assert attached.id == key.id
    end

    test "filters out the platform row even when the harness has a :platform attachment" do
      # An Explorer brain has a :platform attachment, but
      # resolve_for_harness returns the customer key — should be nil.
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

      {:ok, key} = Keys.set_customer_key(payor, "sk-ant-pa-AAAA", validator: valid_validator())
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
      assert Key.platform?(attachment.anthropic_key)
    end

    test "returns the attachment with key preloaded — customer" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      {:ok, key} = Keys.set_customer_key(payor, "sk-ant-XX", validator: valid_validator())
      h = byok!(harness_fixture(org))

      attachment = Keys.resolve_attachment(h.id)
      assert attachment
      assert attachment.anthropic_key.id == key.id
      assert Key.customer?(attachment.anthropic_key)
    end

    test "nil when no attachment exists" do
      org = org_fixture()
      h = harness_fixture(org)
      # No record_entitlement → no attachment.
      assert is_nil(Keys.resolve_attachment(h.id))
    end
  end

  describe "soft_delete/1" do
    test "refuses to delete the platform row" do
      assert {:error, :cannot_delete_platform_key} = Keys.soft_delete(Key.platform())
    end

    test "marks customer key deleted and removes every attachment" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h1 = byok!(harness_fixture(org))
      h2 = byok!(harness_fixture(org))

      {:ok, key} = Keys.set_customer_key(payor, "sk-ant-pa-AAAA", validator: valid_validator())

      assert {:ok, _} = Keys.soft_delete(key)

      assert is_nil(Keys.resolve_for_harness(h1.id))
      assert is_nil(Keys.resolve_for_harness(h2.id))

      # No customer attachments left (the platform row stays).
      customer_count =
        from(ha in HarnessKey,
          join: k in Key,
          on: k.id == ha.anthropic_key_id,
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
      {:ok, key} = Keys.set_customer_key(payor, "sk-ant-pa-AAAA", validator: valid_validator())

      h = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(h, nil, "bring-your-own-key")

      attachment = Keys.resolve_attachment(h.id)
      assert attachment.anthropic_key.id == key.id
      assert Key.customer?(attachment.anthropic_key)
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
      {:ok, _} = Keys.set_customer_key(payor, "sk-ant-pa-AAAA", validator: valid_validator())

      h = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(h, "sub_e", "explorer")

      attachment = Keys.resolve_attachment(h.id)
      assert Key.platform?(attachment.anthropic_key)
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

    test "nil plan does NOT fall through to platform (defensive)" do
      # If the plan can't be resolved (file missing, legacy entitlement,
      # mis-named plan), we MUST NOT default to platform — that's the
      # inverse-leak shape the refactor exists to prevent. No row gets
      # inserted; proxy refuses with 402 on the next call.
      org = org_fixture()
      h = harness_fixture(org)

      :ok = Keys.attach_for_plan(h, nil)

      assert is_nil(Keys.resolve_attachment(h.id))
    end

    test "Explorer → BYOK plan change replaces :platform with :customer / no row" do
      # CRITICAL safety property: when a brain's plan flips from
      # platform-billed to BYOK, the existing :platform attachment must
      # be replaced. Leaving it in place would silently burn platform
      # inference on a BYOK brain — the exact leak the refactor closes.
      org = org_fixture()
      h = harness_fixture(org)

      {:ok, _} = Harnesses.record_entitlement(h, "sub_e", "explorer")
      assert Key.platform?(Keys.resolve_attachment(h.id).anthropic_key)

      {:ok, _} = Harnesses.record_entitlement(h, nil, "bring-your-own-key")

      # Org has no customer key on file → no attachment (wizard
      # handles it later). Crucially, NOT a :platform row.
      assert is_nil(Keys.resolve_attachment(h.id))
    end

    test "BYOK → Explorer plan change replaces :customer with :platform" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      {:ok, key} = Keys.set_customer_key(payor, "sk-ant-SWITCH", validator: valid_validator())
      h = byok!(harness_fixture(org))

      assert Keys.resolve_attachment(h.id).anthropic_key.id == key.id

      {:ok, _} = Harnesses.record_entitlement(h, "sub_e", "explorer")

      # Now a platform attachment; customer key isn't debited.
      attachment = Keys.resolve_attachment(h.id)
      assert Key.platform?(attachment.anthropic_key)
    end
  end

  describe "list_active_for_user/1 + list_active_for_org/1" do
    test "returns only customer keys (platform row excluded)" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      _h = harness_fixture(org)

      {:ok, _old} = Keys.set_customer_key(payor, "sk-ant-1-AAAA", validator: valid_validator())
      {:ok, latest} = Keys.set_customer_key(payor, "sk-ant-2-BBBB", validator: valid_validator())

      assert [active] = Keys.list_active_for_user(payor)
      assert active.id == latest.id
      assert Key.customer?(active)

      assert [_] = Keys.list_active_for_org(org)
    end

    test "other orgs are invisible" do
      payor_a = user_fixture()
      payor_b = user_fixture()
      _org_a = org_fixture(creator: payor_a)
      _org_b = org_fixture(creator: payor_b)

      {:ok, _} = Keys.set_customer_key(payor_a, "sk-ant-AAA-CCCC", validator: valid_validator())

      assert [_] = Keys.list_active_for_user(payor_a)
      assert [] = Keys.list_active_for_user(payor_b)
    end
  end

  describe "Key.platform/0" do
    test "returns the seeded platform row" do
      row = Key.platform()
      assert is_nil(row.custodian_org_id)
      assert Key.platform?(row)
      assert Key.type(row) == :platform
    end
  end
end
