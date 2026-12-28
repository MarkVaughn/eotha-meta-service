// The names and genders of the crew offered for hire (src/lib/crew-generator.js): a blend of science-fiction and
// everyday names. A candidate's gender is drawn first, then a first name that fits it (FIRST_NAMES_BY_GENDER).

/*
 * Third-party notices. Many of these names come from the sources below, under the MIT License:
 *
 *   gdr-sys/NPC-Forge                        Copyright (c) 2026 Nmarc
 *   cyschneck/iau-star-names                 Copyright (c) 2025 Cora Schneck
 *   faker-js/faker                           Copyright (c) 2022-2025 (Faker); based on faker.js,
 *                                            Copyright (c) 2011-2020 Marak Squires
 *   shuheilocale/japanese-personal-name-dataset  Copyright (c) 2022 shuheilocale
 *   AKhateeb/arabic-names                    Copyright (c) 2018 AKhateeb
 *   crazydogen/pynamer_CN                    Copyright (c) 2020 crazydogen
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
 * documentation files (the "Software"), to deal in the Software without restriction, including without
 * limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the
 * Software, and to permit persons to whom the Software is furnished to do so, subject to the following
 * conditions:
 *
 * The above copyright notice and this permission notice shall be included in all copies or substantial portions
 * of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
 * TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
 * THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
 * CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
 * DEALINGS IN THE SOFTWARE.
 *
 * Others are from public-domain sources: mojoaxel/datasets-unisex-first-names-en (Unlicense), dariusk/corpora (CC0)
 * and the U.S. Census Bureau's 2010 surnames.
 */

export const CREW_GENDERS = Object.freeze(['female', 'male', 'nonbinary']);
/** `[gender, weight]` pairs out of 100: the split the backstory relatives have (RELATIVE_GENDERS). */
export const CREW_GENDER_WEIGHTS = Object.freeze([['female', 45], ['male', 45], ['nonbinary', 10]]);

export const FEMALE_FIRST_NAMES = Object.freeze([
  'Abeni', 'Adhara', 'Adwoa', 'Agata', 'Aiko', 'Aino', 'Aisyah', 'Akane', 'Akosua', 'Alika', 'Aludra', 'Amahle',
  'Amara', 'Amélie', 'Aminata', 'Angelina', 'Anjali', 'Asha', 'Astra', 'Astrid', 'Audrey', 'Aurelia', 'Beatriz',
  'Calypso', 'Carmen', 'Céline', 'Claire', 'Cosima', 'Danica', 'Dewi', 'Diya', 'Eira', 'Elara', 'Electra', 'Elena',
  'Ella-Marie', 'Embla', 'Evelyn', 'Fatima', 'Fatou', 'Faye', 'Fiona', 'Freya', 'Hana', 'Hannah', 'Helga', 'Ifeoma',
  'Imara', 'Ingrid', 'Intan', 'Isolde', 'Ivana', 'Izumi', 'Kaida', 'Kari', 'Katrin', 'Keiko', 'Kira', 'Klara', 'Kora',
  'Layla', 'Leda', 'Lerato', 'Linnea', 'Lotte', 'Lucia', 'Lyra', 'Maeve', 'Maja', 'Manon', 'Milena', 'Mira', 'Nadia',
  'Naledi', 'Nashira', 'Nika', 'Nola', 'Nora', 'Odalys', 'Orla', 'Osanna', 'Petra', 'Priya', 'Putri', 'Rachel', 'Renee',
  'Revati', 'Rhea', 'Rosella', 'Runa', 'Sabine', 'Sakura', 'Salma', 'Samira', 'Sari', 'Seren', 'Shreya', 'Signe',
  'Sofia', 'Solène', 'Sophie', 'Soraya', 'Sunniva', 'Talia', 'Tara', 'Tereza', 'Thea', 'Vela', 'Vesna', 'Vespera',
  'Xyla', 'Yara', 'Yasmin', 'Yuki', 'Yuna', 'Zainab', 'Zaniah', 'Zofia', 'Zola', 'Zora'
]);
export const MALE_FIRST_NAMES = Object.freeze([
  'Aadi', 'Adika', 'Aditya', 'Agus', 'Alaric', 'Altair', 'Amadou', 'Anand', 'Anselm', 'Arata', 'Arjun', 'Arthur',
  'Axel', 'Baldr', 'Balthazar', 'Bastien', 'Bilal', 'Björn', 'Bogdan', 'Bram', 'Budi', 'Cade', 'Caelus', 'Caspian',
  'Castor', 'Chinedu', 'Cillian', 'Corin', 'Cygnus', 'Cyrus', 'Daiki', 'Darius', 'Dax', 'Diego', 'Dimas', 'Dimitri',
  'Dylan', 'Einar', 'Emeka', 'Emil', 'Evander', 'Evren', 'Farid', 'Freyr', 'Gabriel', 'Gideon', 'Graham', 'Grant',
  'Guillaume', 'Halden', 'Haruto', 'Helios', 'Hendrik', 'Henrik', 'Hiroshi', 'Hugo', 'Ilya', 'Iskander', 'Jakub',
  'Jaxon', 'Jett', 'Julien', 'Kael', 'Kagiso', 'Kaito', 'Karim', 'Kaveh', 'Kayode', 'Kenji', 'Kito', 'Knox', 'Kofi',
  'Kwame', 'László', 'Leander', 'Lorcan', 'Lukas', 'Marco', 'Marek', 'Mateo', 'Matthias', 'Mikkel', 'Miles', 'Moussa',
  'Nathan', 'Omar', 'Orin', 'Orion', 'Oskar', 'Owen', 'Pierce', 'Piers', 'Pollux', 'Rafael', 'Renji', 'Rigel', 'Rizki',
  'Rohan', 'Samir', 'Samuel', 'Sander', 'Sanjay', 'Severin', 'Sipho', 'Soren', 'Stellan', 'Surya', 'Takashi', 'Tariq',
  'Teodor', 'Thane', 'Thiago', 'Tomasz', 'Torben', 'Ulric', 'Yuri', 'Yusuf', 'Yuto', 'Zaid', 'Zane'
]);
export const NEUTRAL_FIRST_NAMES = Object.freeze([
  'Aarya', 'Abiola', 'Adama', 'Ade', 'Akira', 'Alex', 'Casey', 'Alix', 'Amani', 'Andi', 'Arden', 'Ari', 'Ariel', 'Avery',
  'Bilge', 'Bo', 'Bowie', 'Caelan', 'Camille', 'Chiaki', 'Claude', 'Damilola', 'Dani', 'Deniz', 'Dwi', 'Eka', 'Eyram',
  'Hibiki', 'Hikari', 'Janne', 'Joss', 'Kaelen', 'Kaoru', 'Kim', 'Kiran', 'Linden', 'Lou', 'Luca', 'Lumi', 'Mika',
  'Jules', 'Morgan', 'Mthunzi', 'Nico', 'Nikita', 'Emery', 'Noa', 'Noor', 'Nova', 'Quinn', 'Remy', 'Ren', 'River',
  'Robin', 'Rook', 'Rowan', 'Sage', 'Sora', 'Umut', 'Vesper'
]);
export const LAST_NAMES = Object.freeze([
  'Aaltonen', 'Abboud', 'Acheampong', 'Achterberg', 'Adebayo', 'Adeyemo', 'Afolabi', 'Ajayi', 'Alcor', 'Alhena',
  'Almasi', 'Almeida', 'Alnitak', 'Andersen', 'Andersson', 'Aoki', 'Appiah', 'Arcturus', 'Arnaud', 'Ashworth', 'Aswad',
  'Atkinson', 'Avior', 'Awad', 'Aydın', 'Azevedo', 'Babić', 'Bahar', 'Bakke', 'Bakker', 'Ballard', 'Balogun',
  'Banerjee', 'Bauer', 'Baxter', 'Beaumont', 'Bellini', 'Benson', 'Berger', 'Berglund', 'Bernard', 'Björk', 'Blackwood',
  'Boateng', 'Brandt', 'Brouwer', 'Buchanan', 'Bui', 'Caldwell', 'Calloway', 'Canopus', 'Capella', 'Caph', 'Cardoso',
  'Carver', 'Castellano', 'Çelik', 'Chauhan', 'Chen', 'Chevalier', 'Choi', 'Chopra', 'Cole', 'Conti', 'Coulibaly',
  'Cross', 'Dahl', 'Dekker', 'Delacroix', 'Delgado', 'Demir', 'Deneb', 'Desai', 'Dijkstra', 'Diop', 'Dlamini', 'Dragan',
  'Drake', 'Dumitrescu', 'Dunmore', 'Dvořák', 'Ekström', 'Enif', 'Esposito', 'Farhat', 'Farrow', 'Ferraro', 'Ferreira',
  'Fletcher', 'Flynn', 'Fomalhaut', 'Forsberg', 'Frost', 'Fujimoto', 'Gallagher', 'Gallo', 'Gray', 'Grieve', 'Hadar',
  'Haddad', 'Hakimi', 'Halloran', 'Hart', 'Hassan', 'Haugen', 'Hawthorne', 'Hoang', 'Holloway', 'Holm', 'Holt',
  'Horvat', 'Horváth', 'Hoshino', 'Huang', 'Huynh', 'Ibarra', 'Ionescu', 'Johansson', 'Joshi', 'Jovanovic', 'Kallio',
  'Kane', 'Kang', 'Kapoor', 'Karimov', 'Kaya', 'Keid', 'Keller', 'Kessler', 'Khoury', 'Khumalo', 'Kincaid', 'Kobayashi',
  'Kochab', 'Korhonen', 'Koster', 'Kovács', 'Kowalski', 'Kozlov', 'Kralj', 'Kramer', 'Kraz', 'Kuiper', 'Kulkarni',
  'Kuroda', 'Kusuma', 'Kwon', 'Lacroix', 'Laine', 'Lefevre', 'Liang', 'Lin', 'Lindholm', 'Lindner', 'Lindqvist', 'Liu',
  'Lockhart', 'Lombardi', 'Macleod', 'Mäkinen', 'Malhotra', 'Mansour', 'Marchetti', 'Markab', 'Marsh', 'Matsumoto',
  'Mbeki', 'Medina', 'Mehta', 'Mendoza', 'Mensah', 'Merak', 'Mercer', 'Mercier', 'Mirfak', 'Mirza', 'Mizar', 'Montoya',
  'Moreau', 'Moretti', 'Morozov', 'Nair', 'Nakamura', 'Naos', 'Nassar', 'Navarro', 'Nazarov', 'Ndlovu', 'Nguyen',
  'Nkosi', 'Novak', 'Novotný', 'Nowak', 'Nunki', 'Nygaard', 'Nyman', 'Nyström', 'Okafor', 'Okonkwo', 'Orlov', 'Osborne',
  'Osei', 'Ostrander', 'Owusu', 'Park', 'Patel', 'Pedersen', 'Petrov', 'Pham', 'Phan', 'Polaris', 'Popescu', 'Popov',
  'Porter', 'Pratama', 'Procyon', 'Pryce', 'Purnama', 'Qureshi', 'Rao', 'Raza', 'Reyes', 'Ribeiro', 'Richter',
  'Rousseau', 'Sabik', 'Sadr', 'Şahin', 'Saiph', 'Salazar', 'Salonen', 'Sandvik', 'Santoso', 'Saputra', 'Schedar',
  'Serrano', 'Sharma', 'Sharp', 'Shaula', 'Shimizu', 'Siddiqui', 'Sinclair', 'Singh', 'Sjöberg', 'Sokolov', 'Solberg',
  'Sparks', 'Spencer', 'Spica', 'Stanciu', 'Steele', 'Sterling', 'Stone', 'Strickland', 'Sutton', 'Svoboda', 'Swift',
  'Szabó', 'Takahashi', 'Takeda', 'Tanaka', 'Teixeira', 'Thatcher', 'Thuban', 'Torres', 'Tóth', 'Tran', 'Traoré',
  'Truong', 'Valdez', 'Valenti', 'Vance', 'Varga', 'Vargas', 'Vasseur', 'Vaughan', 'Vega', 'Vermeer', 'Viken',
  'Virtanen', 'Visser', 'Vogel', 'Volkov', 'Voss', 'Wallace', 'Watanabe', 'Weber', 'Wezen', 'Whitaker', 'Wijaya',
  'Wolfe', 'Wu', 'Yamamoto', 'Yoon', 'Yıldız', 'Yılmaz', 'Zamora', 'Zhang', 'Zheng', 'Zhou'
]);

/** The first names a crew member of each gender may have. */
export const FIRST_NAMES_BY_GENDER = Object.freeze({
  female: Object.freeze([...FEMALE_FIRST_NAMES, ...NEUTRAL_FIRST_NAMES]),
  male: Object.freeze([...MALE_FIRST_NAMES, ...NEUTRAL_FIRST_NAMES]),
  nonbinary: NEUTRAL_FIRST_NAMES
});
