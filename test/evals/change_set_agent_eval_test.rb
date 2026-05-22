# frozen_string_literal: true

require "test_helper"

# EVAL TEST - Makes real LLM API calls (ChangeSetAgentService → Anthropic).
# Run: PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/change_set_agent_eval_test.rb
#
# Correctness here is deterministic, so this eval is STRUCTURAL rather than
# LLM-as-judge: for each real use case the agent must propose ops that
# (a) target the right table/columns, (b) resolve cross-op refs to integer
# FKs, (c) apply cleanly to the expected DB state, and (d) revert cleanly.
#
# Use cases (Jamie's original 5; the intro-paragraph case was descoped):
#   UC1  new endorser org + endorse a candidate     (create + jsonb_upsert ref)
#   UC3  new race + 3 people + 3 candidacies         (7 ops, cross-op refs)
#   UC4  endorsement upsert for an existing org      (single jsonb_upsert)
#   UC5  logo swap                                    (single update)
class ChangeSetAgentEvalTest < ActiveSupport::TestCase
  unless ENV["PROMPT_EVAL"] == "1"
    test "skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run eval tests (costs money)"
    end
  else
    setup do
      @verbose = ENV["EVAL_VERBOSE"] == "1"
      @admin = users(:admin_user)
      @election = Election.create!(name: "Eval Primary 2026",
        date: Date.new(2098, 6, 2) + SecureRandom.random_number(20_000))
      @race = Race.create!(name: "Eval Governor", jurisdiction: "California", election: @election)
      @person = Person.create!(name: "Eval Candidate", slug: "eval-cand-#{SecureRandom.hex(3)}")
      @cand = Candidacy.create!(race: @race, person: @person)
      @org = Organization.create!(name: "Eval Endorser", slug: "eval-end-#{SecureRandom.hex(3)}",
        logo_url: "/old-logo.png")
    end

    test "UC5 — logo swap is a single update that applies and reverts" do
      cs = propose("Change #{@org.name} (organization id #{@org.id}) logo_url to /partners/new-logo-v2.png")
      assert_equal 1, cs.ops.size
      op = cs.ops.first
      assert_equal "update", op["op"]
      assert_equal "organizations", op["table"]
      assert_equal "/partners/new-logo-v2.png", op.dig("fields", "logo_url")

      cs.apply!(operator: @admin)
      assert_equal "/partners/new-logo-v2.png", @org.reload.logo_url
      cs.revert!(operator: @admin)
      assert_equal "/old-logo.png", @org.reload.logo_url
    end

    test "UC4 — endorsement upsert for an existing org uses org_id key" do
      cs = propose("Have #{@org.name} (org id #{@org.id}) endorse #{@person.name} " \
                   "(candidacy ##{@cand.id}). Source https://example.org/eval4")
      op = cs.ops.find { |o| o["op"] == "jsonb_array_upsert" }
      assert op, "expected a jsonb_array_upsert op, got #{cs.ops.map { |o| o['op'] }}"
      assert_equal "org_id", op["match_key"]
      assert op["entry"].key?("org_id"), "entry must use org_id, got #{op['entry'].keys}"

      cs.apply!(operator: @admin)
      entry = @cand.reload.endorsements.find { |e| e["org_id"] == @org.id }
      assert entry, "endorsement with integer org_id #{@org.id} not found: #{@cand.endorsements.inspect}"
      cs.revert!(operator: @admin)
      assert @cand.reload.endorsements.none? { |e| e["org_id"] == @org.id }
    end

    test "UC1 — new org + endorse: cross-op ref resolves to an integer FK" do
      cs = propose("Add a new endorser org named Bridge Eval Coalition with website " \
                   "https://bridge.example and logo /partners/bridge.png. Then have it " \
                   "endorse #{@person.name} (candidacy ##{@cand.id}), source https://bridge.example/e")
      create_op = cs.ops.find { |o| o["op"] == "create" && o["table"] == "organizations" }
      upsert_op = cs.ops.find { |o| o["op"] == "jsonb_array_upsert" }
      assert create_op, "expected a create organizations op"
      assert upsert_op, "expected a jsonb_array_upsert op"

      cs.apply!(operator: @admin)
      new_org = Organization.find_by(name: "Bridge Eval Coalition")
      assert new_org, "new org not created"
      entry = @cand.reload.endorsements.last
      assert_kind_of Integer, entry["org_id"], "cross-op ref must resolve to integer"
      assert_equal new_org.id, entry["org_id"]

      cs.revert!(operator: @admin)
      assert_nil Organization.find_by(name: "Bridge Eval Coalition")
      assert @cand.reload.endorsements.none? { |e| e["org_id"] == new_org.id }
    end

    test "UC3 — new race + 3 candidates via cross-op refs applies and reverts" do
      cs = propose("Add a Los Angeles Mayor race to the '#{@election.name}' election " \
                   "(election id #{@election.id}), jurisdiction Los Angeles. Add three " \
                   "candidates to it: Karen Bass (incumbent), Rick Caruso, Kevin de Leon. " \
                   "Create the people and the candidacies.")
      creates = cs.ops.select { |o| o["op"] == "create" }
      assert creates.size >= 7, "expected >=7 create ops (1 race + 3 people + 3 candidacies), got #{cs.ops.size}"

      cs.apply!(operator: @admin)
      race = Race.find_by(name: "Los Angeles Mayor") || Race.where("name ILIKE ?", "%Los Angeles Mayor%").first
      assert race, "LA Mayor race not created"
      assert_equal "Los Angeles", race.jurisdiction
      assert_equal 3, Candidacy.where(race_id: race.id).count, "expected 3 linked candidacies"

      cs.revert!(operator: @admin)
      assert_nil Race.where("name ILIKE ?", "%Los Angeles Mayor%").first
      assert_equal 0, Candidacy.where(race_id: race.id).count, "cascaded candidacies removed on revert"
    end
  end

  private

  def propose(instruction)
    puts "\n  ▶ EVAL propose: #{instruction[0, 90]}..." if @verbose
    res = ChangeSetAgentService.new(operator: @admin, source: "eval").propose(instruction)
    assert res[:change_set_id], "agent did not propose a change set. tool_calls=#{res[:tool_calls]} msgs=#{res[:assistant_messages]}"
    cs = ChangeSet.find(res[:change_set_id])
    puts "  ops:\n    #{cs.preview_lines.join("\n    ")}" if @verbose
    cs
  end
end
