require "test_helper"

# Exercises every op + its inverse, cross-op {ref} resolution (incl. the
# deep_resolve_refs regression that previously "worked by accident"), the
# protected-table gate (any table editable except system tables), and the
# blast cap.
class ChangeSetOpExecutorTest < ActiveSupport::TestCase
  setup do
    @election = Election.create!(name: "Test Primary 2026", date: Date.new(2099, 1, 1) + SecureRandom.random_number(30_000))
    @race = Race.create!(name: "Test Mayor", election: @election, jurisdiction: "Testville")
    @person = Person.create!(name: "Jane Test", slug: "jane-test-#{SecureRandom.hex(3)}")
    @cand = Candidacy.create!(race: @race, person: @person)
    @org = Organization.create!(name: "Test Org", slug: "test-org-#{SecureRandom.hex(3)}")
    @ex = ChangeSetOpExecutor.new(operator: nil)
  end

  # --- update ---
  test "update writes new values and inverse restores prior" do
    inv = @ex.execute!({ "op" => "update", "table" => "organizations",
                         "id" => @org.id, "fields" => { "name" => "Renamed" } }, idx: 0)
    assert_equal "Renamed", @org.reload.name
    assert_equal "update", inv["op"]
    assert_equal "Test Org", inv["fields"]["name"]

    @ex.execute_inverse!(inv)
    assert_equal "Test Org", @org.reload.name
  end

  test "update writes an arbitrary column — no column allowlist" do
    inv = @ex.execute!({ "op" => "update", "table" => "organizations",
                         "id" => @org.id, "fields" => { "gl_affinity_score" => 99 } }, idx: 0)
    assert_equal 99, @org.reload.gl_affinity_score
    @ex.execute_inverse!(inv)
  end

  test "an unknown column is refused cleanly, not as an opaque AR error" do
    err = assert_raises(ChangeSetOpExecutor::NotEditable) do
      @ex.execute!({ "op" => "update", "table" => "organizations",
                     "id" => @org.id, "fields" => { "not_a_real_column" => "x" } }, idx: 0)
    end
    assert_match(/unknown column/, err.message)
  end

  test "a previously-restricted table (elections) is now editable" do
    inv = @ex.execute!({ "op" => "update", "table" => "elections",
                         "id" => @election.id, "fields" => { "name" => "Renamed Primary" } }, idx: 0)
    assert_equal "Renamed Primary", @election.reload.name
    @ex.execute_inverse!(inv)
    assert_equal "Test Primary 2026", @election.reload.name
  end

  test "a protected system table is refused" do
    err = assert_raises(ChangeSetOpExecutor::NotEditable) do
      @ex.execute!({ "op" => "update", "table" => "change_sets",
                     "id" => 1, "fields" => { "summary" => "x" } }, idx: 0)
    end
    assert_match(%r{system/infrastructure}, err.message)
  end

  test "protected_table? gates system/infra tables, allows the rest" do
    assert ChangeSetOpExecutor.protected_table?("schema_migrations")
    assert ChangeSetOpExecutor.protected_table?("change_sets")
    assert ChangeSetOpExecutor.protected_table?("solid_queue_jobs")
    refute ChangeSetOpExecutor.protected_table?("organizations")
    refute ChangeSetOpExecutor.protected_table?("elections")
    refute ChangeSetOpExecutor.protected_table?("users")
  end

  test "a protected table is refused under a non-canonical alias (denylist bypass)" do
    # "change_set" / "ChangeSet" classify to the ChangeSet model whose
    # table_name is the protected "change_sets" — the gate resolves the
    # model first so every alias is refused, not just the canonical string.
    %w[change_set Change_Set ChangeSet].each do |alias_name|
      assert_raises(ChangeSetOpExecutor::NotEditable, "#{alias_name} must be refused") do
        @ex.execute!({ "op" => "update", "table" => alias_name,
                       "id" => 1, "fields" => { "summary" => "x" } }, idx: 0)
      end
    end
  end

  test "klass_for refuses a string that resolves to a non-AR constant" do
    assert_raises(ChangeSetOpExecutor::NotEditable) { @ex.klass_for("Kernel") }
    assert_raises(ChangeSetOpExecutor::NotEditable) { @ex.klass_for("Object") }
  end

  test "delete is refused when an inbound FK child is outside the CASCADES manifest" do
    # elections has no CASCADES entry; @race.election_id points at it. The
    # bridge cannot snapshot races for revert, so the delete is gated.
    err = assert_raises(ChangeSetOpExecutor::BlastRadiusExceeded) do
      @ex.execute!({ "op" => "delete", "table" => "elections", "id" => @election.id }, idx: 0)
    end
    assert_match(/cannot snapshot/, err.message)
    assert Election.exists?(@election.id), "delete refused — election untouched"
  end

  # --- create + cross-op refs (the regression) ---
  test "create registers PK and inverse deletes it" do
    inv = @ex.execute!({ "op" => "create", "table" => "organizations",
                         "attrs" => { "name" => "New Org", "slug" => "new-#{SecureRandom.hex(3)}" } }, idx: 0)
    new_id = inv["id"]
    assert Organization.exists?(new_id)
    @ex.execute_inverse!(inv)
    assert_not Organization.exists?(new_id)
  end

  test "deep cross-op ref resolves to an INTEGER fk, not a placeholder" do
    # Regression: {"ref":0} nested inside a jsonb entry must resolve to the
    # integer PK. The old bug left {"ref"=>0} in the saved row and "passed"
    # because the broken forward + broken inverse canceled out.
    @ex.execute!({ "op" => "create", "table" => "organizations",
                   "attrs" => { "name" => "Ref Org", "slug" => "ref-#{SecureRandom.hex(3)}" } }, idx: 0)
    @ex.execute!({ "op" => "jsonb_array_upsert", "table" => "candidacies", "id" => @cand.id,
                   "field" => "endorsements", "match_key" => "org_id",
                   "entry" => { "org_id" => { "ref" => 0 }, "position" => "endorse" } }, idx: 1)
    saved = @cand.reload.endorsements.last
    assert_kind_of Integer, saved["org_id"]
    assert_not_equal({ "ref" => 0 }, saved["org_id"])
  end

  test "unresolved ref raises" do
    assert_raises(KeyError) do
      @ex.execute!({ "op" => "update", "table" => "organizations",
                     "id" => { "ref" => 9 }, "fields" => { "name" => "x" } }, idx: 0)
    end
  end

  # --- jsonb upsert / remove with exact inverse ---
  test "jsonb_array_upsert appends then displaces, inverse restores exact prior array" do
    @cand.update_column(:endorsements, [{ "org_id" => 1, "position" => "endorse" }])
    inv = @ex.execute!({ "op" => "jsonb_array_upsert", "table" => "candidacies", "id" => @cand.id,
                         "field" => "endorsements", "match_key" => "org_id",
                         "entry" => { "org_id" => 1, "position" => "oppose" } }, idx: 0)
    assert_equal "oppose", @cand.reload.endorsements.first["position"]
    assert_equal "jsonb_set", inv["op"]

    @ex.execute_inverse!(inv)
    assert_equal "endorse", @cand.reload.endorsements.first["position"]
  end

  test "jsonb_array_remove drops matching, inverse restores" do
    @cand.update_column(:endorsements, [{ "org_id" => 1 }, { "org_id" => 2 }])
    inv = @ex.execute!({ "op" => "jsonb_array_remove", "table" => "candidacies", "id" => @cand.id,
                         "field" => "endorsements", "match" => { "org_id" => 1 } }, idx: 0)
    assert_equal [2], @cand.reload.endorsements.map { |e| e["org_id"] }
    @ex.execute_inverse!(inv)
    assert_equal [1, 2], @cand.reload.endorsements.map { |e| e["org_id"] }.sort
  end

  # --- delete + cascade + restore ---
  test "delete races cascades candidacies and restores at original pk when free" do
    rid, cid = @race.id, @cand.id
    inv = @ex.execute!({ "op" => "delete", "table" => "races", "id" => rid }, idx: 0)
    assert_not Race.exists?(rid)
    assert_not Candidacy.exists?(cid)
    assert_equal "restore", inv["op"]

    @ex.execute_inverse!(inv)
    assert Race.exists?(rid), "race restored at original pk"
    assert Candidacy.where(race_id: rid).exists?, "cascaded candidacy restored"
  end

  test "delete restore uses a NEW pk and rewires children when original pk is taken" do
    rid = @race.id
    inv = @ex.execute!({ "op" => "delete", "table" => "races", "id" => rid }, idx: 0)
    # squat the freed pk
    Race.connection.exec_query(
      JsonbInsertBuilder.new(Race, { "id" => rid, "name" => "squatter",
        "election_id" => @election.id, "created_at" => Time.current,
        "updated_at" => Time.current, "lock_version" => 0 }, id: rid).to_sql
    )
    @ex.execute_inverse!(inv)
    assert_equal "squatter", Race.find(rid).name
    restored = Race.where(name: "Test Mayor").last
    assert restored && restored.id != rid, "restored at a new pk"
    assert Candidacy.where(race_id: restored.id).exists?, "child rewired to new pk"
  end

  test "delete over blast cap is refused without force" do
    Candidacy::MAX = nil
    stub_const_blast = ChangeSetOps::Delete::MAX_BLAST
    refute_nil stub_const_blast
    # build > MAX_BLAST dependents cheaply by stubbing the cap low
    ChangeSetOps::Delete.const_set(:MAX_BLAST, 0)
    assert_raises(ChangeSetOpExecutor::BlastRadiusExceeded) do
      @ex.execute!({ "op" => "delete", "table" => "races", "id" => @race.id }, idx: 0)
    end
  ensure
    ChangeSetOps::Delete.const_set(:MAX_BLAST, stub_const_blast)
  end

  test "force overrides the blast cap" do
    orig = ChangeSetOps::Delete::MAX_BLAST
    ChangeSetOps::Delete.const_set(:MAX_BLAST, 0)
    ex = ChangeSetOpExecutor.new(operator: nil, allow_force: true)
    assert_nothing_raised do
      ex.execute!({ "op" => "delete", "table" => "races", "id" => @race.id, "force" => true }, idx: 0)
    end
  ensure
    ChangeSetOps::Delete.const_set(:MAX_BLAST, orig)
  end

  test "op-level force alone does NOT override the cap (not brain-settable)" do
    orig = ChangeSetOps::Delete::MAX_BLAST
    ChangeSetOps::Delete.const_set(:MAX_BLAST, 0)
    # allow_force defaults false: the proposing brain put force:true in the
    # op, but only the operator's elevated path may unlock the cap.
    assert_raises(ChangeSetOpExecutor::BlastRadiusExceeded) do
      @ex.execute!({ "op" => "delete", "table" => "races", "id" => @race.id, "force" => true }, idx: 0)
    end
  ensure
    ChangeSetOps::Delete.const_set(:MAX_BLAST, orig)
  end

  # P1 regression: a *proposed* restore op must not bypass the gate. restore
  # is inverse-only; allowing it through execute! = arbitrary INSERT into any
  # table — including protected/system tables — outside the editable gate.
  test "proposed restore op is rejected (inverse-only)" do
    err = assert_raises(ChangeSetOpExecutor::NotEditable) do
      @ex.execute!({ "op" => "restore", "table" => "users",
                     "parent" => { "id" => 1, "email_address" => "x@y.z", "admin" => true },
                     "dependent_rows" => [], "dependent_jsonb_entries" => [] }, idx: 0)
    end
    assert_match(/inverse-only/, err.message)
    assert_not User.exists?(email_address: "x@y.z")
  end

  test "proposed jsonb_set op is rejected (inverse-only)" do
    assert_raises(ChangeSetOpExecutor::NotEditable) do
      @ex.execute!({ "op" => "jsonb_set", "table" => "candidacies", "id" => @cand.id,
                     "field" => "endorsements", "value" => [] }, idx: 0)
    end
  end

  test "captured restore inverse still replays via execute_inverse! (revert unaffected)" do
    rid = @race.id
    inv = @ex.execute!({ "op" => "delete", "table" => "races", "id" => rid }, idx: 0)
    assert_equal "restore", inv["op"]
    assert_nothing_raised { @ex.execute_inverse!(inv) }
    assert Race.exists?(rid)
  end

  test "editable_columns_doc describes the open model + protected tables" do
    doc = ChangeSetOpExecutor.editable_columns_doc
    assert_includes doc, "Any Garry's List table and column"
    assert_includes doc, "schema_migrations"
    assert_includes doc, "solid_"
  end
end
