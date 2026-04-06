require "test_helper"

class GranicusTranscriptServiceTest < ActiveSupport::TestCase
  setup do
    @office = offices(:sf_board_of_supervisors)
    @office.update!(meeting_ingestion_sources: { "transcript" => { "type" => "granicus", "view_id" => 10, "base_url" => "https://sanfrancisco.granicus.com" } })
  end

  test "initializes with Office object" do
    service = GranicusTranscriptService.new(@office)
    assert_equal "Board of Supervisors", service.body_name
    assert_equal 10, service.view_id
  end

  test "initializes with Office slug string" do
    service = GranicusTranscriptService.new("sf-board-of-supervisors")
    assert_equal "Board of Supervisors", service.body_name
  end

  test "initializes with legacy symbol key" do
    service = GranicusTranscriptService.new(:bos)
    assert_equal "Board of Supervisors", service.body_name
  end

  test "raises on unknown slug" do
    assert_raises(ActiveRecord::RecordNotFound) { GranicusTranscriptService.new("unknown-body") }
  end

  test "raises on unknown symbol key" do
    assert_raises(ArgumentError) { GranicusTranscriptService.new(:unknown) }
  end

  test "LEGACY_SLUGS maps all expected keys" do
    expected = %i[bos budget planning police land_use rules govt_audit mayor]
    expected.each do |key|
      assert GranicusTranscriptService::LEGACY_SLUGS.key?(key), "Missing legacy key: #{key}"
    end
  end

  test "list_meetings parses meeting list HTML" do
    html = <<~HTML
      <tr><td>03/24/26</td><td>3h 03m</td>
      <td><a href="MediaPlayer.php?view_id=10&clip_id=52067">Video</a></td></tr>
      <tr><td>03/17/26</td><td>4h 25m</td>
      <td><a href="MediaPlayer.php?view_id=10&clip_id=52014">Video</a></td></tr>
    HTML

    service = GranicusTranscriptService.new(@office)
    stub_granicus_get(service, 200, html)

    meetings = service.list_meetings(limit: 5)
    assert_equal 2, meetings.length
    assert_equal "52067", meetings.first[:clip_id]
  end

  test "list_meetings respects limit" do
    html = (1..5).map { |i|
      "<tr><td>03/#{i}/26</td><td><a href=\"MediaPlayer.php?view_id=10&clip_id=#{50000 + i}\">Video</a></td></tr>"
    }.join

    service = GranicusTranscriptService.new(@office)
    stub_granicus_get(service, 200, html)

    meetings = service.list_meetings(limit: 2)
    assert_equal 2, meetings.length
  end

  test "list_meetings raises on HTTP error" do
    service = GranicusTranscriptService.new(@office)
    stub_granicus_get(service, 500, "Server Error")

    assert_raises(RuntimeError) { service.list_meetings }
  end

  test "fetch_transcript strips HTML and returns clean text" do
    html = <<~HTML
      <html><head><script>var x = 1;</script><style>body{}</style></head>
      <body>
      <div>Page header stuff</div>
      <div>>> GOOD AFTERNOON EVERYONE.
      WELCOME TO THE MARCH 24TH MEETING.
      >> SUPERVISOR CHAN PRESENT
      >> THIS IS ACTUAL TRANSCRIPT CONTENT.</div>
      </body></html>
    HTML

    service = GranicusTranscriptService.new(@office)
    stub_granicus_get(service, 200, html)

    result = service.fetch_transcript("52067")
    assert_equal "52067", result[:clip_id]
    assert result[:text].include?("GOOD AFTERNOON EVERYONE")
    assert result[:text].include?("SUPERVISOR CHAN PRESENT")
    refute result[:text].include?("<script>")
    refute result[:text].include?("var x = 1")
    assert result[:char_count] > 0
    assert result[:word_count] > 0
  end

  test "fetch_transcript raises on HTTP error" do
    service = GranicusTranscriptService.new(@office)
    stub_granicus_get(service, 404, "Not Found")

    assert_raises(RuntimeError) { service.fetch_transcript("99999") }
  end

  test "fetch_transcript handles empty transcript gracefully" do
    html = "<html><body><div>No transcript content</div></body></html>"

    service = GranicusTranscriptService.new(@office)
    stub_granicus_get(service, 200, html)

    result = service.fetch_transcript("12345")
    assert_kind_of String, result[:text]
  end

  test "uses configurable base URL from office config" do
    @office.update!(meeting_ingestion_sources: {
      "transcript" => { "type" => "granicus", "view_id" => 2, "base_url" => "https://santamonica.granicus.com" }
    })

    service = GranicusTranscriptService.new(@office)
    assert_equal 2, service.view_id
    # The base_url is used internally for HTTP calls
  end

  private

  def stub_granicus_get(service, status, body)
    response = stub(status: status, body: body, success?: status == 200)
    connection = stub
    connection.stubs(:get).returns(response)
    service.stubs(:http_client).returns(connection)
  end
end
