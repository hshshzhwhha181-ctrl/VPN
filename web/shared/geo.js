/*
 * Strekoza VPN - places: which country and city a server's label means, and
 * which city the device's time zone stands for. Plain script (no modules),
 * ES2017 max. No DOM, no network, no geolocation.
 *
 * Strekoza.Geo.locate(location, name) -> { cc, country, city, lat, lon } | null
 *     location   what the server says about its place ("Stockholm", "Стокгольм",
 *                "Stockholm, Sweden", "SE", "Frankfurt am Main", "de-fra-1" ...)
 *     name       the server's name, used when the location says nothing or
 *                names only the country
 *     country, city are Russian. city is null when only the country is known;
 *     lat, lon then point at the city where that country usually hosts servers.
 *     null: nothing recognised, show the label as it is.
 *
 * Strekoza.Geo.here() -> { city, lat, lon } | null
 *     The main city of the device's time zone (Intl). It is a stand-in for the
 *     start of the route, not the position of the phone: all of European Russia
 *     from Smolensk to Kazan is "Москва".
 *
 * Strekoza.Geo.countries   { SE: 'Швеция', ... }, every country locate() knows.
 */
(function (global) {
  'use strict';

  // code: Russian name, other spellings
  var COUNTRIES = {
    AE: ['ОАЭ', 'uae', 'united arab emirates', 'emirates', 'эмираты', 'объединенные арабские эмираты'],
    AM: ['Армения', 'armenia'],
    AT: ['Австрия', 'austria', 'osterreich'],
    AU: ['Австралия', 'australia'],
    AZ: ['Азербайджан', 'azerbaijan'],
    BE: ['Бельгия', 'belgium'],
    BG: ['Болгария', 'bulgaria'],
    BR: ['Бразилия', 'brazil', 'brasil'],
    BY: ['Беларусь', 'belarus', 'белоруссия'],
    CA: ['Канада', 'canada'],
    CH: ['Швейцария', 'switzerland', 'schweiz', 'suisse'],
    CY: ['Кипр', 'cyprus'],
    CZ: ['Чехия', 'czech republic', 'czechia', 'czech'],
    DE: ['Германия', 'germany', 'deutschland', 'фрг'],
    DK: ['Дания', 'denmark'],
    EE: ['Эстония', 'estonia'],
    ES: ['Испания', 'spain', 'espana'],
    FI: ['Финляндия', 'finland', 'suomi'],
    FR: ['Франция', 'france'],
    GB: ['Великобритания', 'united kingdom', 'great britain', 'britain', 'england', 'англия', 'британия'],
    GE: ['Грузия', 'georgia'],
    GR: ['Греция', 'greece'],
    HK: ['Гонконг'],
    HU: ['Венгрия', 'hungary'],
    IE: ['Ирландия', 'ireland'],
    IL: ['Израиль', 'israel'],
    IN: ['Индия', 'india'],
    IS: ['Исландия', 'iceland'],
    IT: ['Италия', 'italy', 'italia'],
    JP: ['Япония', 'japan'],
    KR: ['Южная Корея', 'south korea', 'korea', 'корея'],
    KZ: ['Казахстан', 'kazakhstan'],
    LT: ['Литва', 'lithuania'],
    LU: ['Люксембург'],
    LV: ['Латвия', 'latvia'],
    MD: ['Молдова', 'moldova', 'молдавия'],
    NL: ['Нидерланды', 'netherlands', 'the netherlands', 'nederland', 'holland', 'голландия'],
    NO: ['Норвегия', 'norway', 'norge'],
    PL: ['Польша', 'poland', 'polska'],
    PT: ['Португалия', 'portugal'],
    RO: ['Румыния', 'romania'],
    RS: ['Сербия', 'serbia'],
    RU: ['Россия', 'russia', 'russian federation', 'рф', 'российская федерация'],
    SE: ['Швеция', 'sweden', 'sverige'],
    SG: ['Сингапур'],
    SK: ['Словакия', 'slovakia'],
    TR: ['Турция', 'turkey', 'turkiye'],
    UA: ['Украина', 'ukraine'],
    US: ['США', 'usa', 'united states', 'united states of america', 'america', 'америка'],
    UZ: ['Узбекистан', 'uzbekistan'],
    ZA: ['ЮАР', 'south africa']
  };

  // country, Russian name, latitude, longitude, other spellings, data centre codes.
  // The first city of a country stands for the whole country.
  var CITIES = [
    ['AE', 'Дубай', 25.20, 55.27, 'dubai', 'dxb'],
    ['AE', 'Абу-Даби', 24.45, 54.38, 'abu dhabi', 'auh'],
    ['AE', 'Фуджейра', 25.13, 56.33, 'fujairah', 'fjr'],
    ['AM', 'Ереван', 40.18, 44.51, 'yerevan|erevan', 'evn'],
    ['AT', 'Вена', 48.21, 16.37, 'vienna|wien', 'vie'],
    ['AU', 'Сидней', -33.87, 151.21, 'sydney', 'syd'],
    ['AZ', 'Баку', 40.41, 49.87, 'baku', 'gyd'],
    ['BE', 'Брюссель', 50.85, 4.35, 'brussels|bruxelles|brussel', 'bru'],
    ['BG', 'София', 42.70, 23.32, 'sofia', 'sof'],
    ['BR', 'Сан-Паулу', -23.55, -46.63, 'sao paulo', 'gru|sao'],
    ['BY', 'Минск', 53.90, 27.57, 'minsk', 'msq'],
    ['CA', 'Торонто', 43.65, -79.38, 'toronto', 'yyz|tor'],
    ['CA', 'Монреаль', 45.50, -73.57, 'montreal', 'yul'],
    ['CA', 'Боарнуа', 45.32, -73.87, 'beauharnois', 'bhs'],
    ['CA', 'Ванкувер', 49.28, -123.12, 'vancouver', 'yvr'],
    ['CH', 'Цюрих', 47.38, 8.54, 'zurich|zuerich', 'zrh'],
    ['CH', 'Женева', 46.20, 6.14, 'geneva|geneve', 'gva'],
    ['CY', 'Лимасол', 34.68, 33.04, 'limassol|лимассол', ''],
    ['CY', 'Никосия', 35.19, 33.38, 'nicosia', 'nic'],
    ['CZ', 'Прага', 50.08, 14.44, 'prague|praha', 'prg'],
    ['CZ', 'Брно', 49.20, 16.61, 'brno', 'brq'],
    ['DE', 'Франкфурт', 50.11, 8.68, 'frankfurt|frankfurt am main|frankfurt main|франкфурт на майне', 'fra'],
    ['DE', 'Берлин', 52.52, 13.40, 'berlin', 'ber'],
    ['DE', 'Нюрнберг', 49.45, 11.08, 'nuremberg|nurnberg|nuernberg', 'nue|nbg'],
    ['DE', 'Фалькенштайн', 50.48, 12.37, 'falkenstein', 'fsn'],
    ['DE', 'Дюссельдорф', 51.23, 6.77, 'dusseldorf|duesseldorf', 'dus'],
    ['DE', 'Мюнхен', 48.14, 11.58, 'munich|munchen|muenchen', 'muc'],
    ['DE', 'Гамбург', 53.55, 9.99, 'hamburg', 'ham'],
    ['DE', 'Карлсруэ', 49.01, 8.40, 'karlsruhe', ''],
    ['DK', 'Копенгаген', 55.68, 12.57, 'copenhagen|kobenhavn', 'cph'],
    ['EE', 'Таллин', 59.44, 24.75, 'tallinn|tallin|таллинн', 'tll'],
    ['ES', 'Мадрид', 40.42, -3.70, 'madrid', 'mad'],
    ['ES', 'Барселона', 41.39, 2.17, 'barcelona', 'bcn'],
    ['FI', 'Хельсинки', 60.17, 24.94, 'helsinki', 'hel'],
    ['FR', 'Париж', 48.86, 2.35, 'paris', 'par|cdg'],
    ['FR', 'Страсбург', 48.57, 7.75, 'strasbourg', 'sbg|sxb'],
    ['FR', 'Рубе', 50.69, 3.17, 'roubaix', 'rbx'],
    ['FR', 'Гравлин', 50.99, 2.13, 'gravelines', 'gra'],
    ['FR', 'Марсель', 43.30, 5.37, 'marseille', 'mrs'],
    ['GB', 'Лондон', 51.51, -0.13, 'london', 'lon|lhr'],
    ['GB', 'Манчестер', 53.48, -2.24, 'manchester', 'man'],
    ['GE', 'Тбилиси', 41.72, 44.79, 'tbilisi', 'tbs'],
    ['GR', 'Афины', 37.98, 23.73, 'athens|athina', 'ath'],
    ['HK', 'Гонконг', 22.32, 114.17, 'hong kong|hongkong|гонгконг', 'hkg'],
    ['HU', 'Будапешт', 47.50, 19.04, 'budapest', 'bud'],
    ['IE', 'Дублин', 53.35, -6.26, 'dublin', 'dub'],
    ['IL', 'Тель-Авив', 32.09, 34.78, 'tel aviv', 'tlv'],
    ['IN', 'Мумбаи', 19.08, 72.88, 'mumbai|bombay', 'bom'],
    ['IN', 'Бангалор', 12.97, 77.59, 'bangalore|bengaluru', 'blr'],
    ['IS', 'Рейкьявик', 64.15, -21.94, 'reykjavik', 'kef|rkv'],
    ['IT', 'Милан', 45.46, 9.19, 'milan|milano', 'mil|mxp'],
    ['IT', 'Рим', 41.90, 12.50, 'rome|roma', 'fco'],
    ['JP', 'Токио', 35.68, 139.69, 'tokyo', 'tyo|nrt|hnd'],
    ['JP', 'Осака', 34.69, 135.50, 'osaka', 'osa|kix'],
    ['KR', 'Сеул', 37.57, 126.98, 'seoul', 'sel|icn'],
    ['KZ', 'Алматы', 43.24, 76.95, 'almaty|алма ата|алмата', 'ala'],
    ['KZ', 'Астана', 51.17, 71.43, 'astana|nur sultan', 'nqz|tse'],
    ['KZ', 'Караганда', 49.80, 73.10, 'karaganda|qaraghandy', 'kgf'],
    ['LT', 'Вильнюс', 54.69, 25.28, 'vilnius', 'vno'],
    ['LT', 'Шяуляй', 55.93, 23.32, 'siauliai', 'sqq'],
    ['LU', 'Люксембург', 49.61, 6.13, 'luxembourg|luxemburg', 'lux'],
    ['LV', 'Рига', 56.95, 24.11, 'riga', 'rix'],
    ['MD', 'Кишинёв', 47.01, 28.86, 'chisinau|kishinev', 'kiv|rmo'],
    ['NL', 'Амстердам', 52.37, 4.90, 'amsterdam', 'ams'],
    ['NL', 'Роттердам', 51.92, 4.48, 'rotterdam', 'rtm'],
    ['NL', 'Налдвейк', 51.99, 4.21, 'naaldwijk', ''],
    ['NL', 'Дронтен', 52.52, 5.72, 'dronten', ''],
    ['NL', 'Меппел', 52.70, 6.19, 'meppel', ''],
    ['NO', 'Осло', 59.91, 10.75, 'oslo', 'osl'],
    ['PL', 'Варшава', 52.23, 21.01, 'warsaw|warszawa', 'waw'],
    ['PT', 'Лиссабон', 38.72, -9.14, 'lisbon|lisboa', 'lis'],
    ['RO', 'Бухарест', 44.43, 26.10, 'bucharest|bucuresti', 'otp|buh'],
    ['RS', 'Белград', 44.79, 20.45, 'belgrade|beograd', 'beg'],
    ['RU', 'Москва', 55.76, 37.62, 'moscow|moskva|мск', 'mow|msk'],
    ['RU', 'Санкт-Петербург', 59.94, 30.31, 'saint petersburg|st petersburg|sankt petersburg|petersburg|петербург|питер|спб', 'led|spb'],
    ['RU', 'Казань', 55.79, 49.12, 'kazan', 'kzn'],
    ['RU', 'Екатеринбург', 56.84, 60.61, 'yekaterinburg|ekaterinburg', 'svx|ekb'],
    ['RU', 'Новосибирск', 55.01, 82.93, 'novosibirsk', 'ovb|nsk'],
    ['RU', 'Хабаровск', 48.48, 135.07, 'khabarovsk', 'khv'],
    ['RU', 'Владивосток', 43.12, 131.89, 'vladivostok', 'vvo'],
    ['SE', 'Стокгольм', 59.33, 18.07, 'stockholm', 'sto|arn'],
    ['SE', 'Гётеборг', 57.71, 11.97, 'gothenburg|goteborg', 'got'],
    ['SE', 'Мальмё', 55.60, 13.00, 'malmo', 'mma'],
    ['SG', 'Сингапур', 1.35, 103.82, 'singapore', 'sin|sgp'],
    ['SK', 'Братислава', 48.15, 17.11, 'bratislava', 'bts'],
    ['TR', 'Стамбул', 41.01, 28.98, 'istanbul', 'ist'],
    ['TR', 'Анкара', 39.93, 32.86, 'ankara', 'esb'],
    ['TR', 'Измир', 38.42, 27.14, 'izmir', 'adb'],
    ['TR', 'Бурса', 40.18, 29.06, 'bursa', ''],
    ['UA', 'Киев', 50.45, 30.52, 'kyiv|kiev|київ', 'kbp|iev'],
    ['US', 'Нью-Йорк', 40.71, -74.01, 'new york|new york city|new jersey|secaucus', 'nyc|jfk|ewr'],
    ['US', 'Ашберн', 39.04, -77.49, 'ashburn|эшберн', 'iad|ash'],
    ['US', 'Майами', 25.76, -80.19, 'miami', 'mia'],
    ['US', 'Атланта', 33.75, -84.39, 'atlanta', 'atl'],
    ['US', 'Чикаго', 41.88, -87.63, 'chicago', 'chi|ord'],
    ['US', 'Даллас', 32.78, -96.80, 'dallas', 'dfw|dal'],
    ['US', 'Денвер', 39.74, -104.99, 'denver', 'den'],
    ['US', 'Лас-Вегас', 36.17, -115.14, 'las vegas', 'las'],
    ['US', 'Лос-Анджелес', 34.05, -118.24, 'los angeles', 'lax'],
    ['US', 'Сан-Хосе', 37.34, -121.89, 'san jose', 'sjc'],
    ['US', 'Сан-Франциско', 37.77, -122.42, 'san francisco', 'sfo'],
    ['US', 'Сиэтл', 47.61, -122.33, 'seattle', 'sea'],
    ['US', 'Хилсборо', 45.52, -122.99, 'hillsboro', 'hil|pdx'],
    ['UZ', 'Ташкент', 41.31, 69.24, 'tashkent', 'tas'],
    ['ZA', 'Йоханнесбург', -26.20, 28.05, 'johannesburg', 'jnb']
  ];

  // Time zone: Russian city name [, latitude, longitude when it is not in CITIES]
  var ZONES = {
    'Europe/Kaliningrad': ['Калининград', 54.71, 20.51],
    'Europe/Moscow': ['Москва'],
    'Europe/Simferopol': ['Симферополь', 44.95, 34.10],
    'Europe/Kirov': ['Киров', 58.60, 49.66],
    'Europe/Volgograd': ['Волгоград', 48.71, 44.51],
    'Europe/Astrakhan': ['Астрахань', 46.35, 48.04],
    'Europe/Saratov': ['Саратов', 51.53, 46.03],
    'Europe/Ulyanovsk': ['Ульяновск', 54.32, 48.40],
    'Europe/Samara': ['Самара', 53.20, 50.15],
    'Asia/Yekaterinburg': ['Екатеринбург'],
    'Asia/Omsk': ['Омск', 54.99, 73.37],
    'Asia/Novosibirsk': ['Новосибирск'],
    'Asia/Barnaul': ['Барнаул', 53.35, 83.78],
    'Asia/Tomsk': ['Томск', 56.50, 84.97],
    'Asia/Novokuznetsk': ['Новокузнецк', 53.76, 87.11],
    'Asia/Krasnoyarsk': ['Красноярск', 56.01, 92.87],
    'Asia/Irkutsk': ['Иркутск', 52.29, 104.30],
    'Asia/Chita': ['Чита', 52.03, 113.50],
    'Asia/Yakutsk': ['Якутск', 62.03, 129.73],
    'Asia/Khandyga': ['Хандыга', 62.66, 135.55],
    'Asia/Vladivostok': ['Владивосток'],
    'Asia/Ust-Nera': ['Усть-Нера', 64.57, 143.23],
    'Asia/Magadan': ['Магадан', 59.57, 150.80],
    'Asia/Sakhalin': ['Южно-Сахалинск', 46.96, 142.74],
    'Asia/Srednekolymsk': ['Среднеколымск', 67.46, 153.71],
    'Asia/Kamchatka': ['Петропавловск-Камчатский', 53.02, 158.65],
    'Asia/Anadyr': ['Анадырь', 64.73, 177.51],
    'Europe/Minsk': ['Минск'],
    'Europe/Kiev': ['Киев'],
    'Europe/Kyiv': ['Киев'],
    'Europe/Chisinau': ['Кишинёв'],
    'Europe/Tallinn': ['Таллин'],
    'Europe/Riga': ['Рига'],
    'Europe/Vilnius': ['Вильнюс'],
    'Asia/Tbilisi': ['Тбилиси'],
    'Asia/Yerevan': ['Ереван'],
    'Asia/Baku': ['Баку'],
    'Asia/Almaty': ['Алматы'],
    'Asia/Qostanay': ['Костанай', 53.21, 63.62],
    'Asia/Qyzylorda': ['Кызылорда', 44.85, 65.51],
    'Asia/Aqtobe': ['Актобе', 50.28, 57.21],
    'Asia/Aqtau': ['Актау', 43.65, 51.16],
    'Asia/Atyrau': ['Атырау', 47.11, 51.92],
    'Asia/Oral': ['Уральск', 51.23, 51.37],
    'Asia/Tashkent': ['Ташкент'],
    'Asia/Samarkand': ['Самарканд', 39.65, 66.96],
    'Asia/Bishkek': ['Бишкек', 42.87, 74.59],
    'Asia/Dushanbe': ['Душанбе', 38.56, 68.77],
    'Asia/Ashgabat': ['Ашхабад', 37.95, 58.38],
    'Europe/Helsinki': ['Хельсинки'],
    'Europe/Stockholm': ['Стокгольм'],
    'Europe/Oslo': ['Осло'],
    'Europe/Copenhagen': ['Копенгаген'],
    'Europe/Warsaw': ['Варшава'],
    'Europe/Berlin': ['Берлин'],
    'Europe/Amsterdam': ['Амстердам'],
    'Europe/Brussels': ['Брюссель'],
    'Europe/Paris': ['Париж'],
    'Europe/London': ['Лондон'],
    'Europe/Dublin': ['Дублин'],
    'Europe/Madrid': ['Мадрид'],
    'Europe/Lisbon': ['Лиссабон'],
    'Europe/Rome': ['Рим'],
    'Europe/Zurich': ['Цюрих'],
    'Europe/Vienna': ['Вена'],
    'Europe/Prague': ['Прага'],
    'Europe/Bratislava': ['Братислава'],
    'Europe/Budapest': ['Будапешт'],
    'Europe/Belgrade': ['Белград'],
    'Europe/Podgorica': ['Подгорица', 42.44, 19.26],
    'Europe/Zagreb': ['Загреб', 45.81, 15.98],
    'Europe/Ljubljana': ['Любляна', 46.06, 14.51],
    'Europe/Bucharest': ['Бухарест'],
    'Europe/Sofia': ['София'],
    'Europe/Athens': ['Афины'],
    'Europe/Istanbul': ['Стамбул'],
    'Asia/Istanbul': ['Стамбул'],
    'Asia/Nicosia': ['Никосия'],
    'Europe/Nicosia': ['Никосия'],
    'Asia/Jerusalem': ['Тель-Авив'],
    'Africa/Cairo': ['Каир', 30.04, 31.24],
    'Asia/Dubai': ['Дубай'],
    'Asia/Kolkata': ['Мумбаи'],
    'Asia/Calcutta': ['Мумбаи'],
    'Asia/Colombo': ['Коломбо', 6.93, 79.85],
    'Asia/Bangkok': ['Бангкок', 13.76, 100.50],
    'Asia/Ho_Chi_Minh': ['Хошимин', 10.82, 106.63],
    'Asia/Saigon': ['Хошимин', 10.82, 106.63],
    'Asia/Makassar': ['Денпасар', -8.65, 115.22],
    'Asia/Jakarta': ['Джакарта', -6.21, 106.85],
    'Asia/Singapore': ['Сингапур'],
    'Asia/Hong_Kong': ['Гонконг'],
    'Asia/Shanghai': ['Шанхай', 31.23, 121.47],
    'Asia/Ulaanbaatar': ['Улан-Батор', 47.92, 106.92],
    'Asia/Seoul': ['Сеул'],
    'Asia/Tokyo': ['Токио'],
    'America/New_York': ['Нью-Йорк'],
    'America/Toronto': ['Торонто'],
    'America/Chicago': ['Чикаго'],
    'America/Denver': ['Денвер'],
    'America/Los_Angeles': ['Лос-Анджелес'],
    'America/Sao_Paulo': ['Сан-Паулу'],
    'America/Argentina/Buenos_Aires': ['Буэнос-Айрес', -34.60, -58.38],
    'America/Buenos_Aires': ['Буэнос-Айрес', -34.60, -58.38],
    'Australia/Sydney': ['Сидней']
  };

  /* ---- Lookup tables --------------------------------------------------------- */

  // Lower case, no accents, "ё" and "й" folded the same way on both sides,
  // everything that is not a letter or a digit becomes one space.
  function fold(text) {
    return String(text).toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/ø/g, 'o').replace(/ł/g, 'l').replace(/ß/g, 'ss').replace(/æ/g, 'ae')
      .replace(/[^0-9a-zа-яіїє]+/g, ' ').trim();
  }

  var cityByName = Object.create(null);
  var cityByCode = Object.create(null);
  var countryByName = Object.create(null);
  var firstCity = Object.create(null);
  var countryNames = {};

  Object.keys(COUNTRIES).forEach(function (cc) {
    countryNames[cc] = COUNTRIES[cc][0];
    COUNTRIES[cc].forEach(function (name) {
      countryByName[fold(name)] = cc;
    });
  });

  CITIES.forEach(function (city) {
    [city[1]].concat(city[4].split('|')).forEach(function (name) {
      cityByName[fold(name)] = city;
    });
    city[5].split('|').forEach(function (code) {
      if (code) {
        cityByCode[code] = city;
      }
    });
    firstCity[city[0]] = firstCity[city[0]] || city;
  });

  /* ---- Reading a label ---------------------------------------------------------- */

  // The longest run of words found in the table, the leftmost of equal length
  function findPhrase(words, table) {
    for (var size = Math.min(4, words.length); size > 0; size--) {
      for (var i = 0; i + size <= words.length; i++) {
        var hit = table[words.slice(i, i + size).join(' ')];
        if (hit) {
          return hit;
        }
      }
    }
    return null;
  }

  // Codes are short enough to be ordinary words ("in", "am", "man"), so they
  // count only in capitals, with a number ("fra1") or inside a host-like label
  // ("de-fra-1"); a label that is nothing but a code counts in any case.
  function findCode(text, table, pattern) {
    var hostLike = /^[a-z0-9]+([-_.][a-z0-9]+)+$/i.test(text);
    var tokens = text.split(/[^0-9A-Za-z]+/);
    for (var i = 0; i < tokens.length; i++) {
      var match = pattern.exec(tokens[i]);
      if (match && (hostLike || match[2] || match[1] === match[1].toUpperCase() || tokens[i] === text)) {
        var hit = table[match[1].toLowerCase()];
        if (hit) {
          return hit;
        }
      }
    }
    return null;
  }

  // Regional indicator letters: a flag emoji in the label is a country code too
  function flagCode(text) {
    var match = /\ud83c([\udde6-\uddff])\ud83c([\udde6-\uddff])/.exec(text);
    if (!match) {
      return null;
    }
    var cc = String.fromCharCode(match[1].charCodeAt(0) - 0xdde6 + 65, match[2].charCodeAt(0) - 0xdde6 + 65);
    return COUNTRIES[cc] ? cc : null;
  }

  var countryByCode = Object.create(null);
  Object.keys(COUNTRIES).forEach(function (cc) {
    countryByCode[cc.toLowerCase()] = cc;
  });
  countryByCode.uk = 'GB';

  function read(label) {
    var text = typeof label === 'string' ? label.trim() : '';
    if (!text) {
      return null;
    }
    var words = fold(text).split(' ');
    var city = findPhrase(words, cityByName) || findCode(text, cityByCode, /^([a-z]{3})(\d*)$/i);
    if (city) {
      return { cc: city[0], city: city };
    }
    var cc = findPhrase(words, countryByName) || flagCode(text) || findCode(text, countryByCode, /^([a-z]{2})(\d*)$/i);
    return cc ? { cc: cc, city: null } : null;
  }

  function locate(location, name) {
    var place = read(location);
    if (!place || !place.city) {
      // The name may know the city; it may not contradict the country
      var byName = read(name);
      if (byName && (!place || byName.cc === place.cc)) {
        place = byName;
      }
    }
    if (!place) {
      return null;
    }
    var point = place.city || firstCity[place.cc];
    return {
      cc: place.cc,
      country: countryNames[place.cc],
      city: place.city ? place.city[1] : null,
      lat: point[2],
      lon: point[3]
    };
  }

  function placeOfZone(zone) {
    var entry = Object.prototype.hasOwnProperty.call(ZONES, zone) ? ZONES[zone] : null;
    if (!entry) {
      return null;
    }
    var city = entry.length > 1 ? null : cityByName[fold(entry[0])];
    return { city: entry[0], lat: city ? city[2] : entry[1], lon: city ? city[3] : entry[2] };
  }

  function here() {
    var zone = '';
    try {
      zone = new Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    } catch (error) {
      // No Intl in this engine: the start of the route stays unknown
    }
    return placeOfZone(zone);
  }

  var Geo = { locate: locate, here: here, countries: countryNames };

  if (typeof module === 'object' && module.exports) {
    module.exports = { Geo: Geo, placeOfZone: placeOfZone, ZONES: ZONES, CITIES: CITIES };
  }
  if (global) {
    global.Strekoza = global.Strekoza || {};
    global.Strekoza.Geo = Geo;
  }
})(typeof window === 'undefined' ? null : window);
