defmodule GBrain.Inference.Anthropic.KeysTest do
  @moduledoc """
  Pins the customer-key lifecycle: set_customer_key inserts a key, auto-attaches to
  every harness in the user's org; rotation soft-deletes the prior;
  soft_delete clears the attachments; resolve_for_harness reads
  through the junction.

  Security-relevant: every assertion that mentions the encrypted_key
  bytes is also implicitly testing the Cloak round-trip — schema reads
  return plaintext because the field type is `GBrain.Encrypted.Binary`.
  """

  use GBrain.DataCase, async: true

  alias GBrain.Inference.Anthropic.{Key, HarnessKey, Keys}
  alias GBrain.Repo

  import GBrain.TestHelpers

  defp valid_validator, do: fn _key -> :ok end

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

      # Nothing landed.
      assert Repo.aggregate(Key, :count, :id) == 0
    end

    test "errors when the user has no org" do
      orphan = user_fixture()

      assert {:error, :no_org} =
               Keys.set_customer_key(orphan, "sk-ant-test", validator: valid_validator())
    end

    test "inserts a key, hashes it, and attaches to every harness in the org" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h1 = harness_fixture(org)
      h2 = harness_fixture(org)

      assert {:ok, key} =
               Keys.set_customer_key(payor, "sk-ant-paid-AAAA", validator: valid_validator())

      assert key.owner_org_id == org.id
      assert key.added_by_user_id == payor.id
      assert key.key_hint == "…AAAA"
      assert key.key_hash == :crypto.hash(:sha256, "sk-ant-paid-AAAA")
      assert is_nil(key.deleted_at)

      assert Repo.aggregate(Key, :count, :id) == 1

      # Both harnesses got an attachment.
      attachments =
        from(ha in HarnessKey, where: ha.anthropic_key_id == ^key.id)
        |> Repo.all()
        |> Enum.map(& &1.harness_id)
        |> Enum.sort()

      assert attachments == Enum.sort([h1.id, h2.id])
    end

    test "rotation: soft-deletes prior + clears its attachments + reattaches new" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = harness_fixture(org)

      {:ok, old} = Keys.set_customer_key(payor, "sk-ant-old-AAAA", validator: valid_validator())
      {:ok, new} = Keys.set_customer_key(payor, "sk-ant-new-BBBB", validator: valid_validator())

      refute old.id == new.id

      reloaded_old = Repo.get(Key, old.id)
      assert reloaded_old.deleted_at != nil

      # Old attachment gone, new attachment present.
      attached =
        Keys.resolve_for_harness(h.id)

      assert attached.id == new.id
      assert attached.key_hint == "…BBBB"
    end
  end

  describe "resolve_for_harness/1" do
    test "returns nil when no key is attached" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = harness_fixture(org)

      assert is_nil(Keys.resolve_for_harness(h.id))
    end

    test "returns the attached key when present" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = harness_fixture(org)

      {:ok, key} = Keys.set_customer_key(payor, "sk-ant-pa-AAAA", validator: valid_validator())

      attached = Keys.resolve_for_harness(h.id)
      assert attached.id == key.id
    end

    test "filters out soft-deleted keys" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = harness_fixture(org)

      {:ok, key} = Keys.set_customer_key(payor, "sk-ant-pa-AAAA", validator: valid_validator())

      # Soft-delete via the Keys API to also clear the junction row.
      {:ok, _} = Keys.soft_delete(key)

      assert is_nil(Keys.resolve_for_harness(h.id))
    end
  end

  describe "soft_delete/1" do
    test "marks the key deleted and removes every attachment" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h1 = harness_fixture(org)
      h2 = harness_fixture(org)

      {:ok, key} = Keys.set_customer_key(payor, "sk-ant-pa-AAAA", validator: valid_validator())

      assert {:ok, _} = Keys.soft_delete(key)

      # Both harnesses unattached.
      assert is_nil(Keys.resolve_for_harness(h1.id))
      assert is_nil(Keys.resolve_for_harness(h2.id))

      # Junction rows gone.
      assert Repo.aggregate(HarnessKey, :count, :anthropic_key_id) == 0

      # Key row still present, just deleted_at set.
      assert Repo.get(Key, key.id).deleted_at != nil
    end
  end

  describe "attach_to_harness/1" do
    test "no-op when org has no active key" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = harness_fixture(org)

      :ok = Keys.attach_to_harness(h)
      assert is_nil(Keys.resolve_for_harness(h.id))
    end

    test "attaches a newly-created harness to the org's active key" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      {:ok, key} = Keys.set_customer_key(payor, "sk-ant-pa-AAAA", validator: valid_validator())

      # New harness later — the set_customer_key auto-attach already covered
      # the harnesses that existed at paste time, but we test
      # attach_to_harness directly for harnesses created afterwards.
      h_new = harness_fixture(org)

      # harness_fixture goes through Harnesses.create which auto-attaches
      # already — but attach_to_harness is idempotent.
      :ok = Keys.attach_to_harness(h_new)

      assert Keys.resolve_for_harness(h_new.id).id == key.id
    end

    test "idempotent — re-running doesn't duplicate the attachment" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = harness_fixture(org)
      {:ok, _} = Keys.set_customer_key(payor, "sk-ant-pa-AAAA", validator: valid_validator())

      :ok = Keys.attach_to_harness(h)
      :ok = Keys.attach_to_harness(h)

      assert Repo.aggregate(HarnessKey, :count, :harness_id) == 1
    end
  end

  describe "list_active_for_user/1 + list_active_for_org/1" do
    test "returns only this user/org's active keys, newest first" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      _h = harness_fixture(org)

      {:ok, _old} = Keys.set_customer_key(payor, "sk-ant-1-AAAA", validator: valid_validator())
      {:ok, latest} = Keys.set_customer_key(payor, "sk-ant-2-BBBB", validator: valid_validator())

      # Rotation soft-deleted the old, so list_active_for_user shows only the latest.
      assert [active] = Keys.list_active_for_user(payor)
      assert active.id == latest.id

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

  describe "attached?/1" do
    test "true when an active key is attached" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = harness_fixture(org)
      {:ok, _} = Keys.set_customer_key(payor, "sk-ant-tr-AAAA", validator: valid_validator())

      assert Keys.attached?(h.id)
    end

    test "false when nothing is attached" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      h = harness_fixture(org)

      refute Keys.attached?(h.id)
    end
  end

  describe "harness creation auto-attach" do
    test "a harness created after the org's customer key gets attached automatically" do
      payor = user_fixture()
      org = org_fixture(creator: payor)

      {:ok, key} = Keys.set_customer_key(payor, "sk-ant-pa-AAAA", validator: valid_validator())

      # Now create a fresh harness. The Harnesses.create auto_attach_customer_key
      # callback should wire it up.
      h = harness_fixture(org)

      attached = Keys.resolve_for_harness(h.id)
      assert attached.id == key.id
    end
  end
end
