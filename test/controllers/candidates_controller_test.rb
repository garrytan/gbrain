require "test_helper"

class CandidatesControllerTest < ActionDispatch::IntegrationTest
  test "show displays person with race history" do
    get candidate_path("daniel-lurie")
    assert_response :success
    body = response.body.force_encoding("UTF-8")
    assert_match "Daniel Lurie", body
    # Shows both 2024 and 2026 candidacies
    assert_match "November 2026", body
    assert_match "November 2024", body
  end

  test "show orders races newest first" do
    get candidate_path("daniel-lurie")
    assert_response :success
    body = response.body.force_encoding("UTF-8")
    pos_2026 = body.index("November 2026")
    pos_2024 = body.index("November 2024")
    assert pos_2026 < pos_2024, "2026 should appear before 2024"
  end

  test "show displays person bio and website" do
    get candidate_path("daniel-lurie")
    assert_response :success
    assert_match "Nonprofit leader", response.body
    assert_match "daniellurie.com", response.body
  end

  test "show returns 404 for nonexistent slug" do
    get candidate_path("nonexistent-person")
    assert_response :not_found
  end

  test "show is publicly accessible" do
    get candidate_path("daniel-lurie")
    assert_response :success
  end

  test "show renders photo when person.photo_url is set" do
    Person.find_by!(slug: "daniel-lurie").update!(photo_url: "/people-photos/daniel-lurie.jpg")
    get candidate_path("daniel-lurie")
    assert_response :success
    assert_match %r{<img[^>]+src="/people-photos/daniel-lurie\.jpg"}, response.body
  end

  test "show renders initials avatar when person.photo_url is blank" do
    Person.find_by!(slug: "daniel-lurie").update!(photo_url: nil)
    get candidate_path("daniel-lurie")
    assert_response :success
    # No <img> referencing /people-photos; initials block contains "DL"
    refute_match %r{<img[^>]+src="/people-photos/}, response.body
    assert_match(/>\s*DL\s*</, response.body)
  end
end
