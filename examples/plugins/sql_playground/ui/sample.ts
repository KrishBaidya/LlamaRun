/** The sample database the playground starts with. */
export const SAMPLE = `
CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL, born INTEGER);
CREATE TABLE films (id INTEGER PRIMARY KEY, title TEXT NOT NULL, year INTEGER, director_id INTEGER REFERENCES people(id), minutes INTEGER);
CREATE TABLE reviews (id INTEGER PRIMARY KEY, film_id INTEGER REFERENCES films(id), reviewer TEXT, stars INTEGER CHECK (stars BETWEEN 1 AND 5), said TEXT);

INSERT INTO people (id, name, born) VALUES
  (1, 'Ana Ruiz', 1971), (2, 'Kenji Mori', 1965), (3, 'Priya Nair', 1983), (4, 'Tom Becker', 1959), (5, 'Lea Vogel', 1990);

INSERT INTO films (id, title, year, director_id, minutes) VALUES
  (1, 'Salt and Glass', 2004, 1, 112), (2, 'The Quiet Orbit', 2011, 2, 128), (3, 'Paper Lanterns', 2016, 3, 97),
  (4, 'Northbound', 1998, 4, 141), (5, 'Afterlight', 2021, 5, 104), (6, 'Low Tide', 2009, 1, 89),
  (7, 'Signal Fire', 2019, 2, 133), (8, 'Small Hours', 2023, 3, 92);

INSERT INTO reviews (film_id, reviewer, stars, said) VALUES
  (1, 'mara', 4, 'Patient and warm.'), (1, 'jules', 5, 'Stayed with me for days.'), (2, 'mara', 3, 'Beautiful, a little long.'),
  (2, 'oskar', 4, 'The score carries it.'), (3, 'jules', 5, 'Tiny and perfect.'), (3, 'nia', 4, 'Gentle.'),
  (4, 'oskar', 2, 'Felt every minute.'), (4, 'mara', 3, 'Great final act.'), (5, 'nia', 5, 'Best of the year.'),
  (5, 'jules', 4, 'Gorgeous light.'), (6, 'oskar', 3, 'Quiet, maybe too quiet.'), (7, 'nia', 4, 'Big and loud, in a good way.'),
  (7, 'mara', 4, 'Ambitious.'), (8, 'jules', 5, 'A small miracle.'), (8, 'oskar', 4, 'Funny and sad.');
`
