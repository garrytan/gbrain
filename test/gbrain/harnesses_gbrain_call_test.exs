defmodule GBrain.HarnessesGBrainCallTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Harnesses
  alias GBrain.Harnesses.Harness
  alias GBrain.Machines.Machine
  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.Harnesses.OpenClaw.Notes.StubClient
  alias GBrain.Repo

  # Same fixture shape as `notes_test.exs` — harness + running machine
  # + openclaw credential, since the JWT mint requires all three.

  defp running_machine!(harness) do
    {:ok, machine} =
      %{adapter: :docker, status: :running}
      |> Machine.create_changeset()
      |> Repo.insert()

    {:ok, machine} =
      machine
      |> Machine.external_id_changeset("gbrain-machine-#{machine.id}")
      |> Repo.update()

    {:ok, machine} =
      machine
      |> Machine.endpoint_url_changeset("http://127.0.0.1:#{28_000 + harness.id}")
      |> Repo.update()

    {:ok, _harness} =
      harness
      |> Harness.attach_machine_changeset(machine.id)
      |> Repo.update()

    machine
  end

  defp insert_credential!(harness) do
    %{harness_id: harness.id, auth_token: "shared-secret-#{harness.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()
  end

  defp ready_harness do
    harness = harness_fixture(org_fixture())
    _ = running_machine!(harness)
    _ = insert_credential!(harness)
    Repo.reload!(harness)
  end

  describe "list_pages/2" do
    test "unwraps {pages: [...]} into a flat list" do
      h = ready_harness()

      StubClient.put_gbrain_call(h.machine_id, "list_pages", %{
        "pages" => [
          %{"slug" => "people/jamison", "type" => "person", "title" => "Jamison"},
          %{"slug" => "concepts/recall", "type" => "concept", "title" => "Recall"}
        ]
      })

      assert {:ok, pages} = Harnesses.list_pages(h, limit: 10, type: "person")
      assert length(pages) == 2
      assert [%{"slug" => "people/jamison"}, %{"slug" => "concepts/recall"}] = pages
    end

    test "accepts bare list response (gbrain may return either shape)" do
      h = ready_harness()
      StubClient.put_gbrain_call(h.machine_id, "list_pages", %{"pages" => [%{"slug" => "a"}]})
      assert {:ok, [%{"slug" => "a"}]} = Harnesses.list_pages(h)
    end

    test "forwards stringified options as MCP args" do
      h = ready_harness()
      StubClient.put_gbrain_call(h.machine_id, "list_pages", %{"pages" => []})

      _ = Harnesses.list_pages(h, limit: 25, type: "meeting", sort: "updated_desc")

      assert [{"list_pages", args}] = StubClient.gbrain_calls(h.machine_id)

      assert args == %{
               "limit" => 25,
               "type" => "meeting",
               "sort" => "updated_desc"
             }
    end

    test "errors when the harness has no machine" do
      orphan = harness_fixture(org_fixture())
      assert {:error, :no_machine} = Harnesses.list_pages(orphan)
    end
  end

  describe "get_page/2 + put_page/3" do
    test "get_page passes slug through" do
      h = ready_harness()

      StubClient.put_gbrain_call(h.machine_id, "get_page", %{
        "slug" => "people/jamison",
        "type" => "person",
        "compiled_truth" => "# Jamison\n"
      })

      assert {:ok, page} = Harnesses.get_page(h, "people/jamison")
      assert page["slug"] == "people/jamison"
      assert page["compiled_truth"] == "# Jamison\n"

      assert [{"get_page", %{"slug" => "people/jamison"}}] = StubClient.gbrain_calls(h.machine_id)
    end

    test "put_page sends slug + content" do
      h = ready_harness()

      StubClient.put_gbrain_call(h.machine_id, "put_page", %{"ok" => true})

      assert {:ok, %{"ok" => true}} =
               Harnesses.put_page(h, "scratch/test", "# Hello\n\nbody")

      assert [{"put_page", args}] = StubClient.gbrain_calls(h.machine_id)
      assert args["slug"] == "scratch/test"
      assert args["content"] == "# Hello\n\nbody"
    end
  end

  describe "search/3" do
    test "unwraps {results: [...]} and includes the query arg" do
      h = ready_harness()

      StubClient.put_gbrain_call(h.machine_id, "search", %{
        "results" => [
          %{"slug" => "concepts/recall", "score" => 0.91, "snippet" => "..."}
        ]
      })

      assert {:ok, [first]} = Harnesses.search(h, "recall", limit: 5)
      assert first["slug"] == "concepts/recall"

      assert [{"search", args}] = StubClient.gbrain_calls(h.machine_id)
      assert args["query"] == "recall"
      assert args["limit"] == 5
    end
  end

  describe "list_facts/2" do
    test "unwraps {facts: [...]}" do
      h = ready_harness()

      StubClient.put_gbrain_call(h.machine_id, "recall", %{
        "facts" => [
          %{"id" => 1, "entity_slug" => "people-matt", "fact" => "Did a thing"},
          %{"id" => 2, "entity_slug" => "people-matt", "fact" => "Did another"}
        ],
        "total" => 2
      })

      assert {:ok, facts} = Harnesses.list_facts(h, entity: "people-matt", limit: 50)
      assert length(facts) == 2
      assert Enum.map(facts, & &1["id"]) == [1, 2]
    end
  end

  describe "list_entities/2" do
    test "aggregates facts by entity_slug with fact_count + lead fact" do
      h = ready_harness()

      StubClient.put_gbrain_call(h.machine_id, "recall", %{
        "facts" => [
          %{
            "id" => 1,
            "entity_slug" => "people-matt",
            "notability" => "low",
            "valid_from" => "2026-01-01T00:00:00Z",
            "fact" => "Low note"
          },
          %{
            "id" => 2,
            "entity_slug" => "people-matt",
            "notability" => "high",
            "valid_from" => "2026-02-01T00:00:00Z",
            "fact" => "High-notability claim"
          },
          %{
            "id" => 3,
            "entity_slug" => "people-sarah",
            "notability" => "medium",
            "valid_from" => "2026-03-01T00:00:00Z",
            "fact" => "Sarah note"
          }
        ]
      })

      assert {:ok, entities} = Harnesses.list_entities(h, limit: 10)
      # Two distinct entities, sorted by fact_count desc.
      assert [matt, sarah] = entities
      assert matt.entity_slug == "people-matt"
      assert matt.fact_count == 2
      # Lead fact is the high-notability one, even though Sarah's was newer.
      assert matt.lead_fact["id"] == 2
      assert matt.last_seen == "2026-02-01T00:00:00Z"

      assert sarah.entity_slug == "people-sarah"
      assert sarah.fact_count == 1
      assert sarah.lead_fact["id"] == 3
    end

    test "prefix filter limits the entity set" do
      h = ready_harness()

      StubClient.put_gbrain_call(h.machine_id, "recall", %{
        "facts" => [
          %{
            "id" => 1,
            "entity_slug" => "people-matt",
            "notability" => "high",
            "valid_from" => "2026-01-01T00:00:00Z"
          },
          %{
            "id" => 2,
            "entity_slug" => "company-acme",
            "notability" => "high",
            "valid_from" => "2026-01-01T00:00:00Z"
          }
        ]
      })

      assert {:ok, [only]} = Harnesses.list_entities(h, prefix: "people-")
      assert only.entity_slug == "people-matt"
    end

    test "skips facts with no entity_slug" do
      h = ready_harness()

      StubClient.put_gbrain_call(h.machine_id, "recall", %{
        "facts" => [
          %{
            "id" => 1,
            "entity_slug" => nil,
            "notability" => "high",
            "valid_from" => "2026-01-01"
          },
          %{
            "id" => 2,
            "entity_slug" => "people-real",
            "notability" => "high",
            "valid_from" => "2026-01-01"
          }
        ]
      })

      assert {:ok, [only]} = Harnesses.list_entities(h)
      assert only.entity_slug == "people-real"
    end
  end
end
