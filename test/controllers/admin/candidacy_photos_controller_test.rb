require "test_helper"

class Admin::CandidacyPhotosControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @non_admin = users(:verified_user)
    sign_in_as @admin
    @election = elections(:november_2024)
    @candidacy = candidacies(:farrell_mayor_2024)
    @candidacy.person.update!(photo_url: nil)
  end

  def fake_blob(key: "candidate_photos/test.png")
    blob = ActiveStorage::Blob.new(key: key, filename: "test.png", content_type: "image/png", byte_size: 100, checksum: "x")
    ActiveStorage::Blob.stubs(:create_and_upload!).returns(blob)
    CdnUrlService.stubs(:url).with(key).returns("https://cdn.example.com/#{key}")
    blob
  end

  def upload(content_type: "image/png", size: 1024)
    file = Tempfile.new(["test", ".png"])
    file.binmode
    file.write("\x89PNG\r\n\x1a\n" + ("a" * (size - 8)))
    file.rewind
    Rack::Test::UploadedFile.new(file.path, content_type)
  end

  test "non-admin is redirected" do
    sign_in_as @non_admin
    patch admin_election_candidacy_photo_path(@election, @candidacy), params: { photo: upload }
    assert_redirected_to root_path
  end

  test "update uploads photo and sets person.photo_url" do
    fake_blob
    patch admin_election_candidacy_photo_path(@election, @candidacy),
      params: { photo: upload },
      headers: { "Accept" => "text/vnd.turbo-stream.html" }
    assert_response :success
    assert_match %r{cdn\.example\.com/candidate_photos/}, @candidacy.person.reload.photo_url
  end

  test "update rejects invalid content type" do
    patch admin_election_candidacy_photo_path(@election, @candidacy),
      params: { photo: upload(content_type: "application/pdf") }
    assert_redirected_to admin_election_path(@election)
    assert_match(/Invalid file type/, flash[:alert])
    assert_nil @candidacy.person.reload.photo_url
  end

  test "update rejects oversized file" do
    original = Admin::CandidacyPhotosController::MAX_BYTES
    Admin::CandidacyPhotosController.send(:remove_const, :MAX_BYTES)
    Admin::CandidacyPhotosController.const_set(:MAX_BYTES, 100)
    begin
      patch admin_election_candidacy_photo_path(@election, @candidacy),
        params: { photo: upload(size: 500) }
      assert_redirected_to admin_election_path(@election)
      assert_match(/too large/, flash[:alert])
    ensure
      Admin::CandidacyPhotosController.send(:remove_const, :MAX_BYTES)
      Admin::CandidacyPhotosController.const_set(:MAX_BYTES, original)
    end
  end

  test "update with no file shows error" do
    patch admin_election_candidacy_photo_path(@election, @candidacy), params: {}
    assert_redirected_to admin_election_path(@election)
    assert_match(/No file/, flash[:alert])
  end

  test "destroy clears photo_url" do
    @candidacy.person.update!(photo_url: "https://cdn.example.com/old.png")
    delete admin_election_candidacy_photo_path(@election, @candidacy)
    assert_redirected_to admin_election_path(@election)
    assert_nil @candidacy.person.reload.photo_url
  end

  test "destroy redirects non-admin" do
    sign_in_as @non_admin
    delete admin_election_candidacy_photo_path(@election, @candidacy)
    assert_redirected_to root_path
  end
end
