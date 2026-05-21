defmodule Mix.Tasks.Gbrain.Attachments.BackfillTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Attachments.Backfill
  alias GBrain.Inference.AttachmentsBackfill
  alias GBrain.Harnesses
  alias GBrain.Harnesses.Entitlement
  alias GBrain.Inference.AttachmentsBackfill
  alias GBrain.Inference.Anthropic.{HarnessKey, Key}
  alias GBrain.Inference.OpenAI.HarnessKey, as: OpenAIAttachment
  alias GBrain.Repo

  # Helper: insert an entitlement WITHOUT calling record_entitlement,
  # which would stamp the attachment as a side effect. Mirrors the
  # legacy state we're backfilling (entitlement exists, no attachment).
  defp legacy_entitlement!(harness, plan_id) do
    Repo.insert!(%Entitlement{
      harness_id: harness.id,
      stripe_subscription_id: "sub_legacy_#{harness.id}",
      plan_id: plan_id
    })

    harness
  end

  describe "plan_for/1" do
    test "resolves the entitlement's plan_id" do
      org = org_fixture()
      harness = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(harness, "sub_x", "explorer")

      assert %{id: "explorer"} = AttachmentsBackfill.plan_for(harness)
    end

    test "falls back to explorer when plan_id is nil" do
      org = org_fixture()
      harness = harness_fixture(org)
      legacy_entitlement!(harness, nil)

      assert %{id: "explorer"} = AttachmentsBackfill.plan_for(harness)
    end

    test "falls back to explorer when no entitlement exists" do
      org = org_fixture()
      harness = harness_fixture(org)

      assert %{id: "explorer"} = AttachmentsBackfill.plan_for(harness)
    end
  end

  describe "running the task (apply mode)" do
    test "attaches the platform key for an Explorer harness with no attachments" do
      org = org_fixture()
      harness = legacy_entitlement!(harness_fixture(org), "explorer")

      Backfill.run(["--apply"])

      ant = Repo.get_by(HarnessKey, harness_id: harness.id) |> Repo.preload(:anthropic_key)

      oai =
        Repo.get_by(OpenAIAttachment, harness_id: harness.id) |> Repo.preload(:openai_key)

      assert Key.platform?(ant.anthropic_key)
      assert GBrain.Inference.OpenAI.Key.platform?(oai.openai_key)
    end

    test "skips BYOK harnesses with no customer key on file" do
      org = org_fixture()
      harness = legacy_entitlement!(harness_fixture(org), "bring-your-own-key")

      Backfill.run(["--apply"])

      refute Repo.get_by(HarnessKey, harness_id: harness.id)
      refute Repo.get_by(OpenAIAttachment, harness_id: harness.id)
    end

    test "attaches the customer key for a BYOK harness when the org has one" do
      payor = user_fixture()
      org = org_fixture(creator: payor)

      {:ok, key} =
        GBrain.Inference.Anthropic.Keys.set_customer_key(
          payor,
          "sk-ant-test-FILL",
          validator: fn _ -> :ok end
        )

      harness = legacy_entitlement!(harness_fixture(org), "bring-your-own-key")

      Backfill.run(["--apply"])

      ant = Repo.get_by(HarnessKey, harness_id: harness.id) |> Repo.preload(:anthropic_key)
      assert ant.anthropic_key.id == key.id
      assert Key.customer?(ant.anthropic_key)
    end

    test "leaves existing attachments alone (idempotent)" do
      org = org_fixture()
      harness = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(harness, "sub_e", "explorer")

      before_row = Repo.get_by(HarnessKey, harness_id: harness.id)
      assert before_row

      Backfill.run(["--apply"])

      after_row = Repo.get_by(HarnessKey, harness_id: harness.id)
      assert after_row.attached_at == before_row.attached_at
    end

    test "dry-run writes nothing" do
      org = org_fixture()
      harness = legacy_entitlement!(harness_fixture(org), "explorer")

      Backfill.run([])

      refute Repo.get_by(HarnessKey, harness_id: harness.id)
      refute Repo.get_by(OpenAIAttachment, harness_id: harness.id)
    end
  end
end
