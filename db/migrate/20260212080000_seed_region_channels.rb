class SeedRegionChannels < ActiveRecord::Migration[8.1]
  def up
    execute <<~SQL
      INSERT INTO channels (channel_type, name, display_name, description, keywords, metadata, position, is_active, created_at, updated_at)
      VALUES
        ('region', 'sf_bay_area', 'SF Bay Area',
         'San Francisco Bay Area catch-all — regional issues spanning multiple cities',
         '["bay area","sf bay area","san francisco bay area","bay region"]',
         '{}', 1, true, NOW(), NOW()),
        ('region', 'sf', 'San Francisco',
         'San Francisco city — local politics, neighborhoods, city government',
         '["san francisco","sf","the city","mission","soma","tenderloin","sunset","richmond","marina","castro","haight","noe valley","potrero hill","dogpatch","bayview","excelsior","outer sunset"]',
         '{}', 2, true, NOW(), NOW()),
        ('region', 'berkeley', 'Berkeley',
         'Berkeley — UC Berkeley, local politics, city government',
         '["berkeley","cal","uc berkeley","telegraph ave"]',
         '{}', 3, true, NOW(), NOW()),
        ('region', 'oakland', 'Oakland',
         'Oakland — local politics, neighborhoods, city government',
         '["oakland","east oakland","west oakland","lake merritt","jack london square","temescal","rockridge","piedmont"]',
         '{}', 4, true, NOW(), NOW()),
        ('region', 'south_bay', 'South Bay',
         'South Bay — San Jose, Sunnyvale, Cupertino, Mountain View, Palo Alto, Santa Clara, Milpitas',
         '["south bay","san jose","sunnyvale","cupertino","mountain view","palo alto","santa clara","milpitas","campbell","los gatos","saratoga"]',
         '{}', 5, true, NOW(), NOW()),
        ('region', 'peninsula', 'Peninsula',
         'Peninsula — San Mateo, Redwood City, Burlingame, Daly City, South San Francisco, Menlo Park',
         '["peninsula","san mateo","redwood city","burlingame","daly city","south san francisco","menlo park","foster city","san carlos","belmont","half moon bay"]',
         '{}', 6, true, NOW(), NOW()),
        ('region', 'east_bay', 'East Bay',
         'East Bay — Walnut Creek, Concord, Fremont, Hayward, Richmond, Livermore, Dublin, Pleasanton',
         '["east bay","walnut creek","concord","fremont","hayward","richmond","livermore","dublin","pleasanton","antioch","san ramon","danville","contra costa"]',
         '{}', 7, true, NOW(), NOW()),
        ('region', 'los_angeles', 'Los Angeles',
         'Los Angeles metro area — LA city and county politics, neighborhoods',
         '["los angeles","la","hollywood","dtla","venice","santa monica","pasadena","long beach","glendale","burbank"]',
         '{}', 8, true, NOW(), NOW()),
        ('region', 'san_diego', 'San Diego',
         'San Diego metro area — city and county politics',
         '["san diego","sd","la jolla","chula vista","oceanside","carlsbad","escondido"]',
         '{}', 9, true, NOW(), NOW()),
        ('region', 'sacramento', 'Sacramento',
         'Sacramento metro area — state capital, local and state politics',
         '["sacramento","sac","sacto","elk grove","roseville","folsom","west sacramento"]',
         '{}', 10, true, NOW(), NOW()),
        ('region', 'nyc', 'New York City',
         'New York City — Manhattan, Brooklyn, Queens, Bronx, Staten Island',
         '["new york","nyc","manhattan","brooklyn","queens","bronx","staten island","new york city"]',
         '{}', 11, true, NOW(), NOW()),
        ('region', 'seattle', 'Seattle',
         'Seattle metro area — city politics, tech industry, Pacific Northwest',
         '["seattle","bellevue","redmond","tacoma","king county","puget sound"]',
         '{}', 12, true, NOW(), NOW()),
        ('region', 'portland', 'Portland',
         'Portland metro area — city politics, Oregon governance',
         '["portland","pdx","multnomah county","beaverton","hillsboro"]',
         '{}', 13, true, NOW(), NOW())
      ON CONFLICT (name) DO UPDATE SET
        channel_type = EXCLUDED.channel_type,
        display_name = EXCLUDED.display_name,
        description = EXCLUDED.description,
        keywords = EXCLUDED.keywords,
        position = EXCLUDED.position,
        is_active = EXCLUDED.is_active,
        updated_at = NOW()
    SQL
  end

  def down
    execute <<~SQL
      DELETE FROM channels WHERE channel_type = 'region'
    SQL
  end
end
