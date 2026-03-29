require "test_helper"

class InvestigationTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
  end

  test "requires title" do
    investigation = Investigation.new(status: "draft")
    assert_not investigation.valid?
    assert_includes investigation.errors[:title], "can't be blank"
  end

  test "validates status inclusion" do
    investigation = Investigation.new(title: "Test", status: "invalid_status")
    assert_not investigation.valid?
    assert_includes investigation.errors[:status], "is not included in the list"
  end

  test "accepts all valid statuses" do
    Investigation::STATUSES.each do |status|
      investigation = Investigation.new(title: "Test #{status}", status: status)
      assert investigation.valid?, "Expected status '#{status}' to be valid but got: #{investigation.errors.full_messages}"
    end
  end

  test "defaults to draft status" do
    investigation = Investigation.create!(title: "Test Investigation")
    assert_equal "draft", investigation.status
  end

  test "defaults to empty diary" do
    investigation = Investigation.create!(title: "Test Investigation")
    assert_equal [], investigation.diary
  end

  test "defaults to empty hypotheses" do
    investigation = Investigation.create!(title: "Test Investigation")
    assert_equal [], investigation.hypotheses
  end

  test "defaults to empty metadata" do
    investigation = Investigation.create!(title: "Test Investigation")
    assert_equal({}, investigation.metadata)
  end

  test "diary_entries returns diary array" do
    investigation = Investigation.create!(title: "Test", diary: [{ "title" => "Article 1" }])
    assert_equal [{ "title" => "Article 1" }], investigation.diary_entries
  end

  test "diary_entries returns empty array when nil" do
    investigation = Investigation.new(title: "Test", diary: nil)
    assert_equal [], investigation.diary_entries
  end

  test "diarized_urls returns set of urls from diary" do
    investigation = Investigation.create!(
      title: "Test",
      diary: [
        { "url" => "https://example.com/1" },
        { "url" => "https://example.com/2" }
      ]
    )
    assert_equal Set["https://example.com/1", "https://example.com/2"], investigation.diarized_urls
  end

  test "add_diary_entry appends to diary" do
    investigation = Investigation.create!(title: "Test")
    investigation.add_diary_entry({ title: "Article 1", url: "https://example.com/1" })
    investigation.reload
    assert_equal 1, investigation.diary.size
    assert_equal "Article 1", investigation.diary.first["title"]
  end

  test "add_diary_entry deep stringifies keys" do
    investigation = Investigation.create!(title: "Test")
    investigation.add_diary_entry({ title: "Test", nested: { key: "value" } })
    investigation.reload
    entry = investigation.diary.first
    assert entry.key?("title")
    assert entry.key?("nested")
    assert entry["nested"].key?("key")
  end

  test "transition_to! updates status" do
    investigation = Investigation.create!(title: "Test", status: "draft")
    investigation.transition_to!("collecting")
    assert_equal "collecting", investigation.reload.status
  end

  test "transition_to! rejects invalid status" do
    investigation = Investigation.create!(title: "Test")
    assert_raises(ArgumentError) do
      investigation.transition_to!("invalid")
    end
  end

  test "corpus_size from metadata" do
    investigation = Investigation.create!(
      title: "Test",
      metadata: { "corpus_stats" => { "total_articles" => 47 } }
    )
    assert_equal 47, investigation.corpus_size
  end

  test "corpus_size falls back to diary size" do
    investigation = Investigation.create!(
      title: "Test",
      diary: [{ "url" => "a" }, { "url" => "b" }]
    )
    assert_equal 2, investigation.corpus_size
  end

  test "belongs_to writer optionally" do
    investigation = Investigation.create!(title: "Test Without Writer")
    assert_nil investigation.writer
  end

  test "belongs_to created_by optionally" do
    investigation = Investigation.create!(title: "Test", created_by: @admin)
    assert_equal @admin, investigation.created_by
  end

  test "scopes" do
    active = Investigation.create!(title: "Active", status: "diarizing")
    complete = Investigation.create!(title: "Complete", status: "complete")

    assert_includes Investigation.active, active
    assert_not_includes Investigation.active, complete

    assert_includes Investigation.complete, complete
    assert_not_includes Investigation.complete, active
  end
end
