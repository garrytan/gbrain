require "test_helper"

class ChangeSetTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @election = Election.create!(name: "CS Primary 2026", date: Date.new(2099, 1, 1) + SecureRandom.random_number(30_000))
    @race = Race.create!(name: "CS Race", election: @election, jurisdiction: "Townsville")
    @person = Person.create!(name: "Pat CS", slug: "pat-cs-#{SecureRandom.hex(3)}")
    @cand = Candidacy.create!(race: @race, person: @person)
  end

  test "validates ops is a non-empty array of well-formed ops" do
    assert_not ChangeSet.new(ops: []).valid?
    assert_not ChangeSet.new(ops: [{ "table" => "x" }]).valid? # missing :op
    cs = ChangeSet.new(status: "proposed",
                       ops: [{ "op" => "update", "table" => "organizations", "id" => 1, "fields" => {} }])
    assert cs.valid?
  end

  test "apply! then revert! round-trips and records audit" do
    org = Organization.create!(name: "RT Org", slug: "rt-#{SecureRandom.hex(3)}")
    cs = ChangeSet.create!(status: "proposed", summary: "t",
      ops: [{ "op" => "update", "table" => "organizations", "id" => org.id,
              "fields" => { "name" => "RT Renamed" } }])
    cs.apply!(operator: @admin)
    assert_equal "applied", cs.status
    assert_equal @admin, cs.applied_by
    assert_equal "RT Renamed", org.reload.name
    assert cs.inverse_ops.any?

    cs.revert!(operator: @admin)
    assert_equal "reverted", cs.status
    assert_equal "RT Org", org.reload.name
  end

  test "apply! is atomic — a failing op rolls back earlier ops" do
    org = Organization.create!(name: "Atomic", slug: "atomic-#{SecureRandom.hex(3)}")
    cs = ChangeSet.create!(status: "proposed", summary: "t",
      ops: [
        { "op" => "update", "table" => "organizations", "id" => org.id, "fields" => { "name" => "Changed" } },
        { "op" => "update", "table" => "organizations", "id" => 99_999_999, "fields" => { "name" => "boom" } }
      ])
    assert_raises(ActiveRecord::RecordNotFound) { cs.apply!(operator: @admin) }
    assert_equal "Atomic", org.reload.name, "first op rolled back"
    assert_equal "proposed", cs.reload.status
  end

  test "apply! enforces optimistic lock via op lock_version" do
    org = Organization.create!(name: "Locked", slug: "lk-#{SecureRandom.hex(3)}")
    org.update_column(:lock_version, 5)
    cs = ChangeSet.create!(status: "proposed", summary: "t",
      ops: [{ "op" => "update", "table" => "organizations", "id" => org.id,
              "lock_version" => 1, "fields" => { "name" => "Stale" } }])
    assert_raises(ActiveRecord::StaleObjectError) { cs.apply!(operator: @admin) }
    assert_equal "Locked", org.reload.name
  end

  test "dry_run! returns before/after without writing" do
    org = Organization.create!(name: "Dry", slug: "dry-#{SecureRandom.hex(3)}")
    cs = ChangeSet.create!(status: "proposed", summary: "t",
      ops: [{ "op" => "update", "table" => "organizations", "id" => org.id,
              "fields" => { "name" => "WouldBe" } }])
    out = cs.dry_run!
    assert_equal "Dry", org.reload.name, "dry run did not write"
    assert_equal "Dry", out.first["before"]["name"]
    assert_equal "WouldBe", out.first["after"]["name"]
  end

  test "reject! only from proposed" do
    cs = ChangeSet.create!(status: "proposed", summary: "t",
      ops: [{ "op" => "update", "table" => "organizations", "id" => 1, "fields" => { "name" => "x" } }])
    cs.reject!
    assert_equal "rejected", cs.status
    assert_raises(RuntimeError) { cs.apply!(operator: @admin) }
  end

  test "classifies a small non-destructive batch as one-click" do
    cs = ChangeSet.new(ops: [{ "op" => "update", "table" => "organizations", "id" => 1, "fields" => { "name" => "x" } }])
    assert_not cs.destructive?
    assert_not cs.large?
    assert_not cs.requires_elevated_confirm?
    assert_nil cs.confirm_token
  end

  test "any delete makes the batch destructive + elevated (token DELETE)" do
    cs = ChangeSet.new(ops: [{ "op" => "delete", "table" => "organizations", "id" => 1 }])
    assert cs.destructive?
    assert cs.requires_elevated_confirm?
    assert_equal "DELETE", cs.confirm_token
  end

  test "a large (>15 ops) non-destructive batch is elevated (token APPLY)" do
    ops = Array.new(16) { |i| { "op" => "update", "table" => "organizations", "id" => i + 1, "fields" => { "name" => "x" } } }
    cs = ChangeSet.new(ops: ops)
    assert cs.large?
    assert_not cs.destructive?
    assert_equal "APPLY", cs.confirm_token
  end

  test "a write to a sensitive auth column is elevated (token APPLY)" do
    cs = ChangeSet.new(ops: [{ "op" => "update", "table" => "users", "id" => 1,
                               "fields" => { "admin" => true } }])
    assert cs.sensitive?
    assert cs.requires_elevated_confirm?
    assert_not cs.destructive?
    assert_equal "APPLY", cs.confirm_token
  end

  test "sensitive? is keyed by table — a same-named column elsewhere is one-click" do
    # newsroom_memberships.role is not an auth column on users; must not trip.
    cs = ChangeSet.new(ops: [{ "op" => "update", "table" => "organizations", "id" => 1,
                               "fields" => { "admin" => "not a real column" } }])
    assert_not cs.sensitive?
    assert_not cs.requires_elevated_confirm?
  end

  test "MAX_OPS is a hard cap — rejected at save and at apply" do
    ops = Array.new(ChangeSet::MAX_OPS + 1) { |i| { "op" => "update", "table" => "organizations", "id" => i + 1, "fields" => { "name" => "x" } } }
    cs = ChangeSet.new(status: "proposed", ops: ops)
    assert_not cs.valid?
    assert_match(/max #{ChangeSet::MAX_OPS}/, cs.errors[:ops].join)

    persisted = ChangeSet.new(status: "proposed", ops: ops)
    persisted.save!(validate: false)
    assert_raises(ChangeSetOpExecutor::BlastRadiusExceeded) { persisted.apply!(operator: @admin) }
  end

  test "consequence_lines spells out a delete cascade for the operator" do
    org = Organization.create!(name: "Cascade Org", slug: "casc-#{SecureRandom.hex(3)}")
    @cand.update_column(:endorsements, [{ "org_id" => org.id, "org_name" => org.name, "position" => "endorse" }])
    cs = ChangeSet.new(ops: [{ "op" => "delete", "table" => "organizations", "id" => org.id }])
    line = cs.consequence_lines.first
    assert_match(/DELETE organizations 'Cascade Org'/, line)
    assert_match(/endorsement entries/, line)
  end

  test "detail_lines shows before -> after for an update (the operator preview)" do
    org = Organization.create!(name: "Detail Org", slug: "det-#{SecureRandom.hex(3)}", description: "old desc")
    cs = ChangeSet.new(ops: [{ "op" => "update", "table" => "organizations", "id" => org.id,
                               "fields" => { "name" => "New Name", "description" => "new desc" } }])
    line = cs.detail_lines.first
    assert_match(/UPDATE organizations##{org.id} \(Detail Org\)/, line)
    assert_match(/name: "Detail Org" → "New Name"/, line)
    assert_match(/description: "old desc" → "new desc"/, line)
  end

  test "detail_lines spells out a delete cascade and create attrs" do
    org = Organization.create!(name: "Casc2", slug: "casc2-#{SecureRandom.hex(3)}")
    @cand.update_column(:endorsements, [{ "org_id" => org.id, "org_name" => org.name, "position" => "endorse" }])
    del = ChangeSet.new(ops: [{ "op" => "delete", "table" => "organizations", "id" => org.id }])
    assert_match(/DELETE organizations 'Casc2'.*endorsement entries/, del.detail_lines.first)

    cre = ChangeSet.new(ops: [{ "op" => "create", "table" => "organizations", "attrs" => { "name" => "Fresh", "region" => "bay" } }])
    assert_match(/CREATE organizations — name="Fresh", region="bay"/, cre.detail_lines.first)
  end

  test "preview_lines renders human-readable bullets" do
    cs = ChangeSet.new(ops: [
      { "op" => "create", "table" => "organizations", "attrs" => { "name" => "Foo" } },
      { "op" => "jsonb_array_upsert", "table" => "candidacies", "id" => 5,
        "field" => "endorsements", "match_key" => "org_id", "entry" => { "org_id" => 9 } }
    ])
    lines = cs.preview_lines
    assert_match(/CREATE organizations — Foo/, lines[0])
    assert_match(/UPSERT candidacies#5.endorsements/, lines[1])
  end
end
