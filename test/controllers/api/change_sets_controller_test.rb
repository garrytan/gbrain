require "test_helper"

# The confirm surface. Auth is the per-user ApiKey + scope primitive (the
# same one the propose/MCP path uses) — NOT the shared tools_key. The key
# authorizes the write AND is the audit identity: `applied_by` is the
# key's user. There is no `actor_email` request field (Brad review — a
# body field would let a caller claim to be anyone). apply/revert/reject
# are idempotent — repeating a done transition returns 200, not 422.
class Api::ChangeSetsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @write_key = ApiKey.create_for_user!(@admin, name: "gl-brain write",
      scopes: "change_sets:read change_sets:write")
    @read_key = ApiKey.create_for_user!(@admin, name: "read only",
      scopes: "change_sets:read")

    @election = Election.create!(name: "CSC Primary",
      date: Date.new(2097, 3, 1) + SecureRandom.random_number(20_000))
    @org = Organization.create!(name: "CSC Org", slug: "csc-#{SecureRandom.hex(3)}")
    @cs = ChangeSet.create!(status: "proposed", summary: "rename",
      ops: [{ "op" => "update", "table" => "organizations", "id" => @org.id,
              "fields" => { "name" => "CSC Renamed" } }])
  end

  def bearer(tok) = { "Authorization" => "Bearer #{tok}" }
  def auth = bearer(@write_key.raw_token)
  def read_auth = bearer(@read_key.raw_token)

  test "apply with no token is 401" do
    post apply_api_change_set_path(@cs), as: :json
    assert_response :unauthorized
    assert_equal "proposed", @cs.reload.status
  end

  test "apply with a garbage token is 401" do
    post apply_api_change_set_path(@cs), headers: bearer("glk_not_a_real_token"), as: :json
    assert_response :unauthorized
    assert_equal "proposed", @cs.reload.status
  end

  test "the shared tools_key no longer works on the write path" do
    shared = Rails.application.credentials.dig(:api, :tools_key).to_s
    post apply_api_change_set_path(@cs), headers: bearer(shared.presence || "x"), as: :json
    assert_response :unauthorized
    assert_equal "proposed", @cs.reload.status
  end

  test "a read-only key can show but cannot apply (scope enforced)" do
    get api_change_set_path(@cs), headers: read_auth, as: :json
    assert_response :success
    post apply_api_change_set_path(@cs), headers: read_auth, as: :json
    assert_response :forbidden
    assert_equal "proposed", @cs.reload.status
  end

  test "a revoked key is rejected" do
    @write_key.revoke!
    post apply_api_change_set_path(@cs), headers: auth, as: :json
    assert_response :unauthorized
    assert_equal "proposed", @cs.reload.status
  end

  test "write key applies; applied_by is the key's user (audit = the credential)" do
    # No actor_email field — the audit identity is the authenticated key.
    post apply_api_change_set_path(@cs), headers: auth, as: :json
    assert_response :success
    assert_equal "applied", JSON.parse(response.body)["status"]
    assert_equal "CSC Renamed", @org.reload.name
    assert_equal @admin, @cs.reload.applied_by
  end

  test "an actor_email body field is ignored — cannot spoof the audit identity" do
    other = users(:regular_user)
    post apply_api_change_set_path(@cs), params: { actor_email: other.email_address },
         headers: auth, as: :json
    assert_response :success
    # applied_by is the key's user, NOT the email the caller put in the body.
    assert_equal @admin, @cs.reload.applied_by
  end

  test "apply is idempotent — applying an already-applied set returns 200" do
    @cs.apply!(operator: @admin)
    post apply_api_change_set_path(@cs), headers: auth, as: :json
    assert_response :success
    assert_equal "applied", JSON.parse(response.body)["status"]
  end

  test "revert is idempotent — reverting an already-reverted set returns 200" do
    @cs.apply!(operator: @admin)
    @cs.revert!(operator: @admin)
    post revert_api_change_set_path(@cs), headers: auth, as: :json
    assert_response :success
    assert_equal "reverted", JSON.parse(response.body)["status"]
  end

  test "reject is idempotent — rejecting an already-rejected set returns 200" do
    @cs.reject!
    post reject_api_change_set_path(@cs), headers: auth, as: :json
    assert_response :success
    assert_equal "rejected", JSON.parse(response.body)["status"]
  end

  test "apply on missing change set is 404" do
    post apply_api_change_set_path(id: 99_999_999), headers: auth, as: :json
    assert_response :not_found
  end

  test "revert undoes an applied change set" do
    @cs.apply!(operator: @admin)
    post revert_api_change_set_path(@cs), headers: auth, as: :json
    assert_response :success
    assert_equal "CSC Org", @org.reload.name
    assert_equal "reverted", @cs.reload.status
  end

  test "revert refuses a still-proposed change set (422, not idempotent no-op)" do
    post revert_api_change_set_path(@cs), headers: auth, as: :json
    assert_response :unprocessable_entity
  end

  test "show returns status + severity + detail_lines (GL-driven card)" do
    get api_change_set_path(@cs), headers: read_auth, as: :json
    assert_response :success
    body = JSON.parse(response.body)
    assert_equal "proposed", body["status"]
    assert_equal 1, body["ops_count"]
    assert_equal false, body["requires_elevated_confirm"]
    assert_nil body["confirm_token"]
    assert_match(/UPDATE organizations##{@org.id}.*name:.*→/, body["detail_lines"].first)
  end

  test "show flips to applied so a phantom/stale card never re-renders" do
    @cs.apply!(operator: @admin)
    get api_change_set_path(@cs), headers: auth, as: :json
    assert_equal "applied", JSON.parse(response.body)["status"]
  end

  test "show marks a delete change set destructive + elevated with a token" do
    cs = ChangeSet.create!(status: "proposed", summary: "del",
      ops: [{ "op" => "delete", "table" => "organizations", "id" => @org.id }])
    get api_change_set_path(cs), headers: read_auth, as: :json
    body = JSON.parse(response.body)
    assert_equal true, body["destructive"]
    assert_equal true, body["requires_elevated_confirm"]
    assert_equal "DELETE", body["confirm_token"]
  end

  test "reject makes Cancel durable (proposed -> rejected)" do
    post reject_api_change_set_path(@cs), headers: auth, as: :json
    assert_response :success
    assert_equal "rejected", @cs.reload.status
  end

  test "reject refuses a non-proposed change set" do
    @cs.apply!(operator: @admin)
    post reject_api_change_set_path(@cs), headers: auth, as: :json
    assert_response :unprocessable_entity
  end

  # Build a race whose deletion cascades to `n` candidacies (blast = n + 1).
  def race_with_candidacies(name, n)
    race = Race.create!(name: name, election: @election, jurisdiction: "Capville")
    n.times do |i|
      person = Person.create!(name: "#{name} P#{i}", slug: "#{name.parameterize}-p#{i}-#{SecureRandom.hex(2)}")
      Candidacy.create!(race: race, person: person)
    end
    race
  end

  test "a brain-set force flag in a delete op does NOT bypass the blast cap" do
    race = race_with_candidacies("CapRaceA", 26)
    cs = ChangeSet.create!(status: "proposed", summary: "force-bypass attempt",
      ops: [{ "op" => "delete", "table" => "races", "id" => race.id, "force" => true }])
    post apply_api_change_set_path(cs), headers: auth, as: :json
    assert_response :unprocessable_entity
    assert_equal "proposed", cs.reload.status
    assert_match(/elevated operator confirmation/, JSON.parse(response.body)["message"])
  end

  test "the operator elevated path (force param) DOES unlock the cap" do
    race = race_with_candidacies("CapRaceB", 26)
    cs = ChangeSet.create!(status: "proposed", summary: "operator force",
      ops: [{ "op" => "delete", "table" => "races", "id" => race.id }])
    post apply_api_change_set_path(cs), params: { force: true }, headers: auth, as: :json
    assert_response :success
    assert_equal "applied", cs.reload.status
  end

  test "brain MCP surface excludes apply/revert/raw-propose (AI cannot write)" do
    names = Gl::McpToolAdapter.build_tools.map(&:name_value)
    refute_includes names, "apply_change_set"
    refute_includes names, "revert_change_set"
    refute_includes names, "propose_change_set"
    assert_includes names, "propose_change_set_from_instruction"
    assert_includes names, "lookup"
    assert_includes names, "list_change_sets"
  end
end
