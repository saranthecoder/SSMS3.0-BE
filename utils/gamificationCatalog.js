/**
 * Central Gamification Store Catalog (with updated elevated pricing,
 * popular Anime & Cartoon avatars, new Themes with effects, Borders,
 * Titles with effects, Animated Effects, Pets, and Name Colors).
 */

const MYSTERY_BOX_PRICES = {
  Bronze: 600,
  Silver: 2500,
  Gold: 7500,
  Diamond: 15000,
  Legendary: 30000
};

const SPIN_TICKET_PRICE = 1500;

const SHOP_ITEMS = [
  // ============================================
  // CARTOON AVATARS (Increased Prices + 8 New Icons)
  // ============================================
  { name: 'Jerry Mouse', category: 'avatar', rarity: 'Common', cost: 1500, value: '/avatars/jerry.png', description: 'The clever mouse who always outsmarts Tom.' },
  { name: 'Tom Cat', category: 'avatar', rarity: 'Common', cost: 2500, value: '/avatars/tom.png', description: 'The lovable cat from Tom & Jerry.' },
  { name: 'Shinchan', category: 'avatar', rarity: 'Common', cost: 4500, value: '/avatars/shinchan.png', description: 'The mischievous kid with endless funny adventures.' },
  { name: 'Doraemon', category: 'avatar', rarity: 'Common', cost: 6500, value: '/avatars/doraemon.png', description: 'The robotic cat from the future with amazing gadgets.' },
  { name: 'Nobita', category: 'avatar', rarity: 'Common', cost: 7500, value: '/avatars/nobita.png', description: 'A kind-hearted boy and Doraemon best friend.' },
  { name: 'Shizuka', category: 'avatar', rarity: 'Common', cost: 8500, value: '/avatars/shizuka.png', description: 'A caring and intelligent friend loved by everyone.' },
  { name: 'Gian', category: 'avatar', rarity: 'Common', cost: 9500, value: '/avatars/gian.png', description: 'The strong neighborhood bully with a good heart.' },
  { name: 'Suneo', category: 'avatar', rarity: 'Common', cost: 10500, value: '/avatars/suneo.png', description: 'The clever and wealthy friend of Nobita.' },
  { name: 'Pikachu', category: 'avatar', rarity: 'Common', cost: 12500, value: '/avatars/pikachu.png', description: 'The worlds most famous Electric Pokémon.' },
  { name: 'Ash Ketchum', category: 'avatar', rarity: 'Common', cost: 14500, value: '/avatars/ash.png', description: 'The determined Pokémon Trainer chasing his dream.' },
  { name: 'Ben Tennyson', category: 'avatar', rarity: 'Common', cost: 16500, value: '/avatars/ben10.png', description: 'Hero of the Omnitrix capable of transforming into aliens.' },
  { name: 'Gwen Tennyson', category: 'avatar', rarity: 'Common', cost: 18500, value: '/avatars/gwen.png', description: 'Ben powerful cousin and expert magician.' },
  { name: 'SpongeBob SquarePants', category: 'avatar', rarity: 'Common', cost: 26000, value: '/avatars/spongebob.png', description: 'The cheerful fry cook from Bikini Bottom.' },
  { name: 'Patrick Star', category: 'avatar', rarity: 'Common', cost: 28000, value: '/avatars/patrick.png', description: 'SpongeBob funny and lovable best friend.' },
  { name: 'Oggy', category: 'avatar', rarity: 'Common', cost: 30000, value: '/avatars/oggy.png', description: 'The blue cat always chased by three cockroaches.' },
  { name: 'Jack', category: 'avatar', rarity: 'Common', cost: 34000, value: '/avatars/jack.png', description: 'The green cat friend of Oggy.' },
  { name: 'Po', category: 'avatar', rarity: 'Common', cost: 40000, value: '/avatars/po.png', description: 'The Dragon Warrior and protector of the Valley of Peace.' },
  // New Cartoon Avatars (Nano Banana HD Portraits + Hyped Pricing)
  { name: 'Mickey Mouse', category: 'avatar', rarity: 'Common', cost: 28000, value: '/avatars/mickey.svg', description: 'Classic cartoon icon bringing upbeat studio spotlight energy.' },
  { name: 'Bugs Bunny', category: 'avatar', rarity: 'Rare', cost: 45000, value: '/avatars/bugs.png', description: 'Quick-witted carrot-munching pop-art trickster.' },
  { name: 'Scooby-Doo', category: 'avatar', rarity: 'Rare', cost: 52000, value: '/avatars/scooby.png', description: 'Mystery-solving Great Dane chasing neon-fog clues.' },
  { name: 'Motu', category: 'avatar', rarity: 'Common', cost: 34000, value: '/avatars/motu.svg', description: 'Samosa-powered hero from Furfuri Nagar.' },
  { name: 'Chhota Bheem', category: 'avatar', rarity: 'Rare', cost: 68000, value: '/avatars/bheem.png', description: 'Laddoo-fueled legendary defender of Dholakpur.' },
  { name: 'Sonic the Hedgehog', category: 'avatar', rarity: 'Epic', cost: 85000, value: '/avatars/sonic.png', description: 'Supersonic speedster tearing past deadlines with cyan lightning.' },
  { name: 'Phineas Flynn', category: 'avatar', rarity: 'Rare', cost: 48000, value: '/avatars/phineas.svg', description: 'Summer inventor building impossible projects every day.' },
  { name: 'Dexter', category: 'avatar', rarity: 'Rare', cost: 56000, value: '/avatars/dexter.svg', description: 'Boy genius running a secret coding laboratory.' },

  // Cartoon Network Legends (Nano Banana HD Portraits)
  { name: 'Johnny Bravo', category: 'avatar', rarity: 'Rare', cost: 42000, value: '/avatars/johnny_bravo.png', description: 'Shades, pompadour, and unstoppable confidence energy.' },
  { name: 'Courage', category: 'avatar', rarity: 'Rare', cost: 46000, value: '/avatars/courage.png', description: 'The brave little pink dog who conquers every fear.' },
  { name: 'Blossom', category: 'avatar', rarity: 'Rare', cost: 48000, value: '/avatars/blossom.png', description: 'Commander and the leader of the Powerpuff Girls.' },
  { name: 'Buttercup', category: 'avatar', rarity: 'Rare', cost: 50000, value: '/avatars/buttercup.png', description: 'The toughest fighter with emerald energy.' },
  { name: 'Samurai Jack', category: 'avatar', rarity: 'Epic', cost: 88000, value: '/avatars/samurai_jack.png', description: 'Disciplined samurai wielding the sacred magic katana.' },
  { name: 'Jake the Dog', category: 'avatar', rarity: 'Rare', cost: 58000, value: '/avatars/jake.png', description: 'Shape-shifting best friend ready for every quest.' },

  // Pogo & Indian Cartoon Favorites (Nano Banana HD Portraits)
  { name: 'Chutki', category: 'avatar', rarity: 'Common', cost: 24000, value: '/avatars/chutki.png', description: 'The smart and loyal best friend of Chhota Bheem.' },
  { name: 'Mighty Raju', category: 'avatar', rarity: 'Epic', cost: 82000, value: '/avatars/mighty_raju.png', description: 'Super-powered young defender flying over Aryanagar.' },
  { name: 'Patlu', category: 'avatar', rarity: 'Common', cost: 34000, value: '/avatars/patlu.png', description: 'The clever strategist and Motu best friend.' },
  { name: 'Kris (Roll No. 21)', category: 'avatar', rarity: 'Rare', cost: 62000, value: '/avatars/kris.png', description: 'Cool blue-skinned hero outsmarting Kanishk every day.' },
  { name: 'Little Singham', category: 'avatar', rarity: 'Epic', cost: 90000, value: '/avatars/little_singham.png', description: 'Youngest super-cop protecting Mirchi Nagar.' },

  // ============================================
  // ANIME AVATARS (Nano Banana HD Portraits + Hyped Pricing)
  // ============================================
  { name: 'Tanjiro Kamado', category: 'avatar', rarity: 'Rare', cost: 50000, value: '/avatars/tanjiro.png', description: 'A brave Demon Slayer determined to save his sister.' },
  { name: 'Nezuko Kamado', category: 'avatar', rarity: 'Rare', cost: 56000, value: '/avatars/nezuko.png', description: 'Tanjiro demon sister who protects humans.' },
  { name: 'Zenitsu Agatsuma', category: 'avatar', rarity: 'Rare', cost: 64000, value: '/avatars/zenitsu.png', description: 'A Thunder Breathing swordsman with hidden potential.' },
  { name: 'Inosuke Hashibira', category: 'avatar', rarity: 'Rare', cost: 72000, value: '/avatars/inosuke.png', description: 'The fearless Beast Breathing warrior.' },
  { name: 'Giyu Tomioka', category: 'avatar', rarity: 'Epic', cost: 84000, value: '/avatars/giyu.png', description: 'The calm and powerful Water Hashira.' },
  { name: 'Kyojuro Rengoku', category: 'avatar', rarity: 'Epic', cost: 100000, value: '/avatars/rengoku.png', description: 'The legendary Flame Hashira who inspired everyone.' },
  { name: 'Shinobu Kocho', category: 'avatar', rarity: 'Epic', cost: 116000, value: '/avatars/shinobu.png', description: 'The graceful Insect Hashira who fights with poison.' },
  { name: 'Mitsuri Kanroji', category: 'avatar', rarity: 'Epic', cost: 190000, value: '/avatars/mitsuri.png', description: 'Love Hashira unleashing blazing sakura whip-blade slashes.' },
  { name: 'Tengen Uzui', category: 'avatar', rarity: 'Epic', cost: 220000, value: '/avatars/tengen.png', description: 'Flamboyant Sound Hashira dominating battles with explosive rhythm.' },
  { name: 'Obanai Iguro', category: 'avatar', rarity: 'Legendary', cost: 255000, value: '/avatars/obanai.png', description: 'Serpent Hashira striking with razor-sharp winding Serpent Breathing.' },
  { name: 'Muichiro Tokito', category: 'avatar', rarity: 'Legendary', cost: 285000, value: '/avatars/muichiro.png', description: 'Mist Hashira sword prodigy shrouded in moonlit battle mist.' },
  { name: 'Sanemi Shinazugawa', category: 'avatar', rarity: 'Legendary', cost: 320000, value: '/avatars/sanemi.png', description: 'Scarred Wind Hashira tearing through demons with tempest cyclones.' },
  { name: 'Akaza', category: 'avatar', rarity: 'Legendary', cost: 420000, value: '/avatars/akaza.png', description: 'Upper Rank Three martial master of Destructive Death shockwaves.' },
  { name: 'Yoriichi Tsugikuni', category: 'avatar', rarity: 'Legendary', cost: 360000, value: '/avatars/yoriichi.png', description: 'The greatest Demon Slayer and creator of Sun Breathing.' },
  { name: 'Kokushibo', category: 'avatar', rarity: 'Mythic', cost: 480000, value: '/avatars/kokushibo.png', description: 'Upper Rank One six-eyed swordsman commanding lunar crescent slashes.' },
  { name: 'Muzan Kibutsuji', category: 'avatar', rarity: 'Mythic', cost: 550000, value: '/avatars/muzan.png', description: 'The Demon King ruling the night with crimson blood-demon authority.' },
  // New Popular Anime Legends (HD Portraits + Premium Hyped Tiers)
  { name: 'Kakashi Hatake', category: 'avatar', rarity: 'Epic', cost: 145000, value: '/avatars/kakashi.png', description: 'Copy Ninja of the Hidden Leaf awakening crimson Sharingan & Chidori lightning.' },
  { name: 'Naruto Uzumaki', category: 'avatar', rarity: 'Epic', cost: 195000, value: '/avatars/naruto.png', description: 'Future Hokage blazing with Nine-Tails golden chakra flames.' },
  { name: 'Sasuke Uchiha', category: 'avatar', rarity: 'Epic', cost: 210000, value: '/avatars/sasuke.png', description: 'Wielder of eternal Sharingan and surging violet-blue Chidori.' },
  { name: 'Roronoa Zoro', category: 'avatar', rarity: 'Legendary', cost: 240000, value: '/avatars/zoro.png', description: 'Three-Sword Style King of Hell unleashing emerald Conqueror Haki slashes.' },
  { name: 'Levi Ackerman', category: 'avatar', rarity: 'Legendary', cost: 265000, value: '/avatars/levi.png', description: 'Humanity\'s strongest captain wielding razor-sharp dual steel blades.' },
  { name: 'Vegeta', category: 'avatar', rarity: 'Legendary', cost: 290000, value: '/avatars/vegeta.png', description: 'Prince of all Saiyans ascending with royal-blue cosmic ki energy.' },
  { name: 'Monkey D. Luffy', category: 'avatar', rarity: 'Legendary', cost: 340000, value: '/avatars/luffy.png', description: 'Captain of the Straw Hat Pirates ablaze with Emperor Conqueror Haki.' },
  { name: 'Son Goku', category: 'avatar', rarity: 'Legendary', cost: 390000, value: '/avatars/goku.png', description: 'Ultra Instinct Saiyan transcending every divine battle limit.' },
  { name: 'Sung Jinwoo', category: 'avatar', rarity: 'Mythic', cost: 450000, value: '/avatars/jinwoo.png', description: 'Shadow Monarch commanding an unstoppable abyssal shadow-flame army.' },
  { name: 'Satoru Gojo', category: 'avatar', rarity: 'Mythic', cost: 520000, value: '/avatars/gojo.png', description: 'Wielder of Limitless and Hollow Purple — the undisputed strongest.' },

  // ============================================
  // PROFILE BORDERS (Elevated Prices + 5 New Borders)
  // ============================================
  { name: 'Bronze Border', category: 'border', rarity: 'Common', cost: 2000, value: 'bronze-glow', description: 'A solid bronze border' },
  { name: 'Silver Border', category: 'border', rarity: 'Common', cost: 4500, value: 'silver-pulse', description: 'A glowing silver border' },
  { name: 'Gold Border', category: 'border', rarity: 'Rare', cost: 12000, value: 'gold-shimmer', description: 'A premium gold border' },
  { name: 'Diamond Border', category: 'border', rarity: 'Rare', cost: 18000, value: 'diamond-sparkle', description: 'Crystal blue border' },
  { name: 'Fire Border', category: 'border', rarity: 'Epic', cost: 22000, value: 'fire-ring', description: 'Pulsing fiery border' },
  { name: 'Galaxy Border', category: 'border', rarity: 'Epic', cost: 25000, value: 'galaxy-swirl', description: 'An elegant space swirl' },
  { name: 'Neon Border', category: 'border', rarity: 'Legendary', cost: 34000, value: 'lightning-arc', description: 'Supercharged neon border' },
  { name: 'Rainbow Spin Border', category: 'border', rarity: 'Legendary', cost: 40000, value: 'rainbow-spin', description: 'Stunning rotating gradient border' },
  { name: 'Emerald Pulse Border', category: 'border', rarity: 'Common', cost: 24000, value: 'emerald-pulse', description: 'Pulsing magic emerald glow' },
  { name: 'Ruby Fire Border', category: 'border', rarity: 'Rare', cost: 26000, value: 'ruby-fire', description: 'Flickering ruby fire flame aura' },
  { name: 'Nebula Cloud Border', category: 'border', rarity: 'Epic', cost: 32000, value: 'nebula-cloud', description: 'Swirling celestial space nebula' },
  { name: 'Frozen Frost Border', category: 'border', rarity: 'Rare', cost: 28000, value: 'frozen-frost', description: 'Chill your profile with a sub-zero icy crystal aura' },
  { name: 'Shadow Assassin Border', category: 'border', rarity: 'Epic', cost: 95000, value: 'shadow-assassin', description: 'For the silent master coders working in the dark' },
  // New Borders
  { name: 'Solar Eclipse Frame', category: 'border', rarity: 'Rare', cost: 30000, value: 'solar-eclipse', description: 'Golden corona ring with eclipse glow' },
  { name: 'Prism Matrix Frame', category: 'border', rarity: 'Epic', cost: 45000, value: 'prism-matrix', description: 'Cyber-spectrum prism border with teal pulse' },
  { name: 'Royal Lotus Aura', category: 'border', rarity: 'Epic', cost: 52000, value: 'royal-lotus', description: 'Imperial rose-gold lotus border' },
  { name: 'Phantom Flame Ring', category: 'border', rarity: 'Legendary', cost: 75000, value: 'phantom-flame', description: 'Spectral violet-ember spirit halo' },
  { name: 'Void Obsidian Ring', category: 'border', rarity: 'Mythic', cost: 120000, value: 'void-obsidian', description: 'Deep abyssal obsidian crown ring' },

  // ============================================
  // THEMES WITH SIGNATURE EFFECTS (Unique Values, Zero Duplicates)
  // ============================================
  { name: 'Abyssal Atlantis Theme', category: 'theme', rarity: 'Rare', cost: 35000, value: 'Ocean', description: 'Bioluminescent deep-ocean currents & luminous cyan caustic workspace glow' },
  { name: 'Astral Midnight Theme', category: 'theme', rarity: 'Rare', cost: 48000, value: 'Midnight', description: 'Starlit indigo deep-space command interface with nebula ambient aura' },
  { name: 'Kyoto Sakura Drift Theme', category: 'theme', rarity: 'Epic', cost: 65000, value: 'Sakura', description: 'Imperial cherry-blossom twilight glow with drifting sakura petal atmosphere' },
  { name: 'Aurora Borealis Theme', category: 'theme', rarity: 'Epic', cost: 85000, value: 'Aurora', description: 'Living northern lights teal-to-violet ribbon waves & glacial panel glass' },
  { name: 'Solar Corona Theme', category: 'theme', rarity: 'Epic', cost: 110000, value: 'Solar', description: 'Radiant golden sunflare corona beams with warm solar prism highlights' },
  { name: 'Neon Tokyo 2099 Theme', category: 'theme', rarity: 'Legendary', cost: 145000, value: 'NeonTokyo', description: 'Cyberpunk magenta & electric cyan skyline grid with holographic HUD scanlines' },
  { name: 'Flame Hashira Inferno Theme', category: 'theme', rarity: 'Legendary', cost: 175000, value: 'Inferno', description: 'Volcanic molten crimson-gold heatwave & rising thermal ember sparks' },
  { name: 'Void Obsidian Eclipse Theme', category: 'theme', rarity: 'Mythic', cost: 220000, value: 'Obsidian', description: 'Ultra-clean obsidian stealth studio with orbiting violet eclipse rings' },
  { name: 'Limitless Infinity Domain Theme', category: 'theme', rarity: 'Mythic', cost: 280000, value: 'InfinityVoid', description: 'Gojo-inspired azure & indigo spatial distortion halos with six-eyes HUD glow' },
  { name: 'Hinokami Sun Breathing Theme', category: 'theme', rarity: 'Mythic', cost: 320000, value: 'SunBreathing', description: 'Sacred crimson-gold Hinokami sun halo, ember surge & scorching blade shimmer' },
  { name: 'Shadow Monarch Arise Theme', category: 'theme', rarity: 'Mythic', cost: 380000, value: 'ShadowMonarch', description: 'Abyssal obsidian-violet shadow flame aura & sovereign necromancer command glow' },

  // ============================================
  // NAME COLORS (Elevated Prices + 4 New Colors)
  // ============================================
  { name: 'Green Namecolor', category: 'namecolor', rarity: 'Common', cost: 1500, value: 'text-green-500', description: 'Display your name in green' },
  { name: 'Blue Namecolor', category: 'namecolor', rarity: 'Common', cost: 2000, value: 'text-blue-500', description: 'Display your name in blue' },
  { name: 'Deep Forest Namecolor', category: 'namecolor', rarity: 'Common', cost: 2800, value: 'text-emerald-600 font-extrabold', description: 'Display your name in deep forest green' },
  { name: 'Purple Namecolor', category: 'namecolor', rarity: 'Rare', cost: 3500, value: 'text-purple-500', description: 'Display your name in purple' },
  { name: 'Crimson Flame Namecolor', category: 'namecolor', rarity: 'Rare', cost: 4800, value: 'text-red-500 font-bold animate-pulse', description: 'Pulsing crimson flame name display' },
  { name: 'Gold Namecolor', category: 'namecolor', rarity: 'Epic', cost: 6500, value: 'text-amber-500', description: 'Display your name in gold shimmer' },
  { name: 'Neon Electric Namecolor', category: 'namecolor', rarity: 'Epic', cost: 8500, value: 'text-cyan-400 font-black animate-pulse', description: 'Supercharged neon electric cyan name display' },
  { name: 'Rainbow Namecolor', category: 'namecolor', rarity: 'Legendary', cost: 14000, value: 'text-transparent bg-clip-text bg-gradient-to-r from-red-500 via-green-500 to-blue-500 font-extrabold', description: 'Rainbow gradient name display' },
  // New Name Colors
  { name: 'Aurora Pulse Namecolor', category: 'namecolor', rarity: 'Epic', cost: 11000, value: 'text-transparent bg-clip-text bg-gradient-to-r from-teal-400 via-cyan-400 to-indigo-400 font-black', description: 'Glacial aurora wave name display' },
  { name: 'Golden Saiyan Namecolor', category: 'namecolor', rarity: 'Legendary', cost: 16000, value: 'text-transparent bg-clip-text bg-gradient-to-r from-yellow-300 via-amber-400 to-orange-500 font-black animate-pulse', description: 'Ascended Super Saiyan gold name shimmer' },
  { name: 'Blood Moon Namecolor', category: 'namecolor', rarity: 'Legendary', cost: 17500, value: 'text-transparent bg-clip-text bg-gradient-to-r from-rose-500 via-red-600 to-purple-500 font-black', description: 'Dark crimson eclipse name shimmer' },
  { name: 'Phantom Void Namecolor', category: 'namecolor', rarity: 'Mythic', cost: 22000, value: 'text-transparent bg-clip-text bg-gradient-to-r from-fuchsia-400 via-violet-400 to-sky-400 font-black animate-pulse', description: 'Shadow Monarch spectral shimmer name' },

  // ============================================
  // PETS (Elevated Prices + 6 New Companions)
  // ============================================
  { name: 'Cat Pet', category: 'pet', rarity: 'Common', cost: 2000, value: 'Cat', description: 'A cute companion cat' },
  { name: 'Dog Pet', category: 'pet', rarity: 'Common', cost: 3500, value: 'Dog', description: 'Your loyal coding friend' },
  { name: 'Robot Pet', category: 'pet', rarity: 'Rare', cost: 5500, value: 'Robot', description: 'A floating mechanical helper' },
  { name: 'Panda Pet', category: 'pet', rarity: 'Rare', cost: 8500, value: 'Panda', description: 'A cute baby panda snacking on bamboo' },
  { name: 'Alien Pet', category: 'pet', rarity: 'Epic', cost: 12500, value: 'Alien', description: 'A little green alien friend floating in a saucer' },
  { name: 'Dragon Pet', category: 'pet', rarity: 'Epic', cost: 14000, value: 'Dragon', description: 'A baby dragon to ignite your code' },
  { name: 'Tiger Pet', category: 'pet', rarity: 'Epic', cost: 16500, value: 'Tiger', description: 'A small tiger cub that roars at bugs' },
  // New Pets
  { name: 'Chopper Pet', category: 'pet', rarity: 'Rare', cost: 11000, value: 'Chopper', description: 'Adorable Straw Hat doctor reindeer companion' },
  { name: 'Groot Pet', category: 'pet', rarity: 'Rare', cost: 13000, value: 'Groot', description: 'Baby tree guardian cheering your commits' },
  { name: 'Pochita Pet', category: 'pet', rarity: 'Epic', cost: 19000, value: 'Pochita', description: 'Loyal chainsaw devil pup companion' },
  { name: 'Shadow Wolf Pet', category: 'pet', rarity: 'Legendary', cost: 26000, value: 'ShadowWolf', description: 'Phantom shadow-realm wolf ally' },
  { name: 'Kurama Fox Pet', category: 'pet', rarity: 'Legendary', cost: 32000, value: 'Kurama', description: 'Nine-tails chakra guardian fox' },
  { name: 'Cyber Unicorn Pet', category: 'pet', rarity: 'Mythic', cost: 40000, value: 'CyberUnicorn', description: 'Holo-mane mythicsprint companion' },

  // ============================================
  // ANIMATED EFFECTS (Elevated Prices + 5 New Effects)
  // ============================================
  { name: 'Sparkles Effect', category: 'effect', rarity: 'Common', cost: 2500, value: 'sparkles', description: 'Sparkling profile effect' },
  { name: 'Fire Effect', category: 'effect', rarity: 'Rare', cost: 5000, value: 'fire-aura', description: 'Fire aura profile effect' },
  { name: 'Snowstorm Effect', category: 'effect', rarity: 'Rare', cost: 6500, value: 'snowstorm', description: 'Winter theme snowflakes falling on your profile' },
  { name: 'Lightning Effect', category: 'effect', rarity: 'Epic', cost: 9500, value: 'lightning-aura', description: 'Crackling lightning effect' },
  { name: 'Heartbeat Aura', category: 'effect', rarity: 'Epic', cost: 11500, value: 'heartbeat', description: 'Pulsing pink heart aura profile effect' },
  { name: 'Cyber Grid Aura', category: 'effect', rarity: 'Legendary', cost: 16000, value: 'cyber-grid', description: 'Green electronic digital grid scanning effect' },
  { name: 'Galaxy Effect', category: 'effect', rarity: 'Legendary', cost: 18000, value: 'galaxy-aura', description: 'Cosmic space halo effect' },
  // New Animated Effects
  { name: 'Sakura Petal Drift', category: 'effect', rarity: 'Rare', cost: 8500, value: 'cherry-blossom', description: 'Drifting pink blossom glow halo' },
  { name: 'Aurora Veil Aura', category: 'effect', rarity: 'Epic', cost: 15000, value: 'aurora-veil', description: 'Shimmering northern lights aura veil' },
  { name: 'Blood Moon Halo', category: 'effect', rarity: 'Epic', cost: 21000, value: 'blood-moon', description: 'Crimson Sharingan-like eclipse halo' },
  { name: 'Super Saiyan Aura', category: 'effect', rarity: 'Legendary', cost: 28000, value: 'super-saiyan', description: 'Blazing golden ki power surge aura' },
  { name: 'Domain Expansion Void', category: 'effect', rarity: 'Mythic', cost: 38000, value: 'domain-expansion', description: 'Infinite void space distortion halo' },

  // ============================================
  // TITLES WITH TITLE EFFECTS (Elevated Prices + 6 New)
  // ============================================
  { name: 'Problem Solver', category: 'title', rarity: 'Common', cost: 2000, value: 'Problem Solver', description: 'Solver of algorithms' },
  { name: 'Pixel Artist', category: 'title', rarity: 'Common', cost: 2400, value: 'Pixel Artist', description: 'Creator of digital block masterpieces' },
  { name: 'Bug Hunter', category: 'title', rarity: 'Common', cost: 3000, value: 'Bug Hunter', description: 'Finder and killer of bugs' },
  { name: 'Code Optimizer', category: 'title', rarity: 'Rare', cost: 4200, value: 'Code Optimizer', description: 'Expert of runtime complexity' },
  { name: 'React Ninja', category: 'title', rarity: 'Rare', cost: 5000, value: 'React Ninja', description: 'React master' },
  { name: 'SQL King', category: 'title', rarity: 'Rare', cost: 6000, value: 'SQL King', description: 'SQL tables master' },
  { name: 'Data Scientist', category: 'title', rarity: 'Epic', cost: 8000, value: 'Data Scientist', description: 'Master of analytics and prediction' },
  { name: 'Java Wizard', category: 'title', rarity: 'Epic', cost: 9500, value: 'Java Wizard', description: 'Java design wizard' },
  { name: 'System Architect', category: 'title', rarity: 'Legendary', cost: 14500, value: 'System Architect', description: 'Designer of scalable systems' },
  { name: 'Legend', category: 'title', rarity: 'Legendary', cost: 19000, value: 'Legend', description: 'A placement ready legend' },
  // New Anime/Styled Titles with Visual Title Effects
  { name: 'Hokage Coder', category: 'title', rarity: 'Epic', cost: 13500, value: 'Hokage Coder', description: 'Blazing orange chakra badge effect' },
  { name: 'Pirate King', category: 'title', rarity: 'Epic', cost: 16000, value: 'Pirate King', description: 'Crimson straw-hat shimmer badge effect' },
  { name: 'Ultra Instinct', category: 'title', rarity: 'Legendary', cost: 22000, value: 'Ultra Instinct', description: 'Silver-aura divine reflex badge effect' },
  { name: 'Shadow Monarch', category: 'title', rarity: 'Legendary', cost: 26000, value: 'Shadow Monarch', description: 'Abyssal purple monarch glow badge effect' },
  { name: 'Limitless Six Eyes', category: 'title', rarity: 'Mythic', cost: 32000, value: 'Limitless Six Eyes', description: 'Glacial cyan infinity shimmer badge effect' },
  { name: 'Grandmaster Architect', category: 'title', rarity: 'Mythic', cost: 38000, value: 'Grandmaster Architect', description: 'Imperial gold crown aura badge effect' },

  // ============================================
  // EXCLUSIVE ACHIEVEMENT REWARDS
  // ============================================
  { name: 'Top 10 Border', category: 'border', rarity: 'Epic', cost: 0, isPurchasable: false, achievementRequired: 'Diamond League', value: 'top-10-border', description: 'Exclusive for Diamond League members' },
  { name: 'Perfect Attendance Aura', category: 'effect', rarity: 'Legendary', cost: 0, isPurchasable: false, achievementRequired: 'Attendance Sovereign', value: 'perfect-attendance-aura', description: 'Perfect 60-day attendance achievement' },
  { name: 'Mock Drive #1 Crown', category: 'avatar', rarity: 'Legendary', cost: 0, isPurchasable: false, achievementRequired: 'Century Coder', value: '/avatars/toper.png', description: 'Top ranking weekly mock drive crown' },
  { name: 'Quiz Master Title', category: 'title', rarity: 'Epic', cost: 0, isPurchasable: false, achievementRequired: 'Coding Legend', value: 'Quiz Master', description: '100% Quiz streak special reward' },
  { name: 'Placement Ready Frame', category: 'border', rarity: 'Legendary', cost: 0, isPurchasable: false, achievementRequired: 'Coding Master', value: 'placement-ready', description: 'Placement Ready animated frame' },
  { name: 'Weekly Warrior Shield', category: 'border', rarity: 'Rare', cost: 0, isPurchasable: false, achievementRequired: 'Weekly Warrior', value: 'weekly-warrior-shield', description: 'Exclusive shield frame for 7-day login streak champions' },
  { name: 'Legend League Crown Border', category: 'border', rarity: 'Legendary', cost: 0, isPurchasable: false, achievementRequired: 'Legend League', value: 'legend-league-crown', description: 'Exclusive royal border for reaching the Legend League' },
  { name: 'Legendary Gold Theme', category: 'theme', rarity: 'Legendary', cost: 0, isPurchasable: false, achievementRequired: 'Millionaire', value: 'Amber', description: 'Exclusive golden theme for coin hoarders' },
  { name: 'Master Purple Theme', category: 'theme', rarity: 'Epic', cost: 0, isPurchasable: false, achievementRequired: 'Coding Legend', value: 'Amethyst', description: 'Exclusive theme for 30-day streak programmers' },
  { name: 'Cosmic Diamond Theme', category: 'theme', rarity: 'Legendary', cost: 0, isPurchasable: false, achievementRequired: 'Legend League', value: 'Cyber', description: 'Stunning cosmic cyan diamond theme for reaching Legend League' },
  { name: 'Ruby Sovereign Theme', category: 'theme', rarity: 'Mythic', cost: 0, isPurchasable: false, achievementRequired: 'Coding Titan', value: 'Crimson', description: 'Deep red obsidian sovereign theme for solving 1000 problems' },
  { name: 'Forest Sovereign Theme', category: 'theme', rarity: 'Epic', cost: 0, isPurchasable: false, achievementRequired: 'Perfect Attendance', value: 'Mint', description: 'Pulsing green nature sovereign theme for 30-day attendance streaks' },
  { name: 'Star Coder Namecolor', category: 'namecolor', rarity: 'Legendary', cost: 0, isPurchasable: false, achievementRequired: 'Century Coder', value: 'text-yellow-400 font-black animate-bounce', description: 'Exclusive golden bouncy name for Century Coder achievers' },
  { name: 'Attendance Sovereign Namecolor', category: 'namecolor', rarity: 'Legendary', cost: 0, isPurchasable: false, achievementRequired: 'Attendance Sovereign', value: 'text-teal-400 font-extrabold animate-pulse', description: 'Exclusive glowing teal name for 60-day attendance heroes' },
  { name: 'Phoenix Pet', category: 'pet', rarity: 'Legendary', cost: 0, isPurchasable: false, achievementRequired: 'Legend League', value: 'Phoenix', description: 'The legendary phoenix bird to guide your path' },
  { name: 'Weekly Warrior Owl', category: 'pet', rarity: 'Rare', cost: 0, isPurchasable: false, achievementRequired: 'Weekly Warrior', value: 'Owl', description: 'A wise night owl pet helping you debug code' },
  { name: 'Legend League Crown Effect', category: 'effect', rarity: 'Legendary', cost: 0, isPurchasable: false, achievementRequired: 'Legend League', value: 'legend-crown-aura', description: 'A halo of sparkling legendary crowns' },
  { name: 'Weekly Warrior Flame', category: 'effect', rarity: 'Epic', cost: 0, isPurchasable: false, achievementRequired: 'Weekly Warrior', value: 'warrior-flame', description: 'A bright green flame surrounding your avatar' },
  { name: 'Weekly Warrior Title', category: 'title', rarity: 'Rare', cost: 0, isPurchasable: false, achievementRequired: 'Weekly Warrior', value: 'Weekly Warrior', description: 'Exclusive title for 7-day login streak champions' },
  { name: 'Attendance Sovereign Title', category: 'title', rarity: 'Legendary', cost: 0, isPurchasable: false, achievementRequired: 'Attendance Sovereign', value: 'Attendance Sovereign', description: 'Exclusive title for 60-day perfect attendance heroes' },
  { name: 'Coding Titan Title', category: 'title', rarity: 'Legendary', cost: 0, isPurchasable: false, achievementRequired: 'Coding Titan', value: 'Coding Titan', description: 'Exclusive title for 1000 solved problems champions' }
];

module.exports = {
  SHOP_ITEMS,
  MYSTERY_BOX_PRICES,
  SPIN_TICKET_PRICE
};
