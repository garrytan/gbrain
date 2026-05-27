class FixKaneAndSandbergAwardNominees < ActiveRecord::Migration[8.0]
  # Two corrections from Garry after first ship:
  # - Kane (x-1) had no link and no photo. Correct handle is @kane.
  # - Erica Sandberg (x-3) had wrong X handle; correct is @EricaJSandberg.
  # Photos for both are now in public/awards/2026/ (downloaded direct from
  # pbs.twimg.com profile_images CDN, 400x400).
  def up
    AwardNominee.where(slug: "x-1").update_all(
      link_url: "https://x.com/kane",
      photo_source_url: "/awards/2026/x-1.jpg"
    )
    AwardNominee.where(slug: "x-3").update_all(
      link_url: "https://x.com/EricaJSandberg",
      photo_source_url: "/awards/2026/x-3.jpg"
    )
  end

  def down
    AwardNominee.where(slug: "x-1").update_all(link_url: nil, photo_source_url: nil)
    AwardNominee.where(slug: "x-3").update_all(link_url: "https://x.com/EricaSandberg")
  end
end
