/**
 * Recreate the presentation screenshots from a running Elidune (branch dev).
 *
 * Prerequisites: API and UI already up (UI proxies /api). Demo data only:
 * fictional patrons, public-domain titles, no real personal data.
 *
 *   ELIDUNE_URL=http://127.0.0.1:3000 node scripts/capture-screens.mjs
 *
 * The first run completes first setup and seeds the database. A later run
 * logs in as the same demo administrator and only retakes the pictures.
 * Patron names appear on the desk, the holds list, and the patron record.
 * They are not opened on a slip, a shelf label, or a deposit-batch report.
 *
 * Adapted for the dev UI at fce2fca: the public landing hides the login form
 * below the `lg` breakpoint, and an inventory session opens from the list.
 */
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import sharp from 'sharp';

const root = path.resolve(import.meta.dirname, '..');
const base = process.env.ELIDUNE_URL ?? 'http://127.0.0.1:3000';
const api = `${base}/api/v1`;

const ADMIN = { login: 'demo.admin', password: 'demoadmin1234' };
const READER_PASSWORD = 'lecteurdemo1234';
const ADULT = { login: 'camille.martin', password: READER_PASSWORD, barcode: 'CAM-1001' };
const CHILD = { login: 'ines.martin', password: READER_PASSWORD, barcode: 'INE-1002' };

const LIBRARY = {
  name: 'Médiathèque du Parc',
  addrLine1: '12 place du Parc',
  addrLine2: 'Accueil, rez-de-chaussée',
  addrPostcode: '69001',
  addrCity: 'Lyon',
  addrCountry: 'FR',
  timezone: 'Europe/Paris',
  phones: ['04 00 12 34 00'],
  email: 'accueil@example.invalid',
  language: 'fr',
};

const shots = [
  { name: 'desk', path: '/loans', prepare: 'desk' },
  { name: 'record', path: null, prepare: 'record' },
  { name: 'catalogue', path: '/biblios', prepare: 'staff' },
  { name: 'holds', path: '/holds', prepare: 'staff' },
  { name: 'settings', path: '/settings?tab=library', prepare: 'staff' },
  { name: 'opac-loans', path: '/my-loans', prepare: 'patron' },
  { name: 'deposits', path: '/deposits', prepare: 'staff' },
  { name: 'acquisitions', path: '/acquisitions?tab=orders', prepare: 'staff' },
  { name: 'weeding', path: '/weeding', prepare: 'staff' },
  { name: 'inventory', path: '/inventory', prepare: 'inventory' },
  { name: 'patrons', path: null, prepare: 'patron-record' },
  { name: 'transits', path: '/transits', prepare: 'staff' },
];

const state = {
  token: '',
  adminId: '',
  adultId: '',
  childId: '',
  recordId: '',
};

const issues = [];

async function call(method, urlPath, { token, body } = {}) {
  const response = await fetch(`${api}${urlPath}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!response.ok) {
    throw new Error(`${method} ${urlPath} -> ${response.status} ${text.slice(0, 800)}`);
  }
  return json;
}

function idOf(value) {
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  for (const key of ['id', 'biblio', 'session', 'user', 'hold', 'item']) {
    const nested = key === 'id' ? value.id : value[key];
    if (nested == null) continue;
    if (key === 'id') return String(nested);
    const found = idOf(nested);
    if (found) return found;
  }
  return '';
}

function rowsOf(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const key of ['items', 'data', 'users', 'biblios', 'vendors', 'funds', 'orders']) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return [];
}

function isbn13(body12) {
  const digits = [...body12].map((char) => Number(char));
  if (digits.length !== 12 || digits.some((digit) => Number.isNaN(digit))) {
    throw new Error(`ISBN body must be 12 digits: ${body12}`);
  }
  const sum = digits.reduce((total, digit, index) => total + digit * (index % 2 === 0 ? 1 : 3), 0);
  return `${body12}${String((10 - (sum % 10)) % 10)}`;
}

async function login(username, password) {
  const body = await call('POST', '/auth/login', { body: { username, password } });
  return body.token;
}

async function acceptInitialPassword(username, password) {
  const body = await call('POST', '/auth/login', { body: { username, password } });
  if (!body.mustChangePassword) return body.token;
  await call('POST', '/auth/change-password', {
    token: body.token,
    body: { newPassword: password },
  });
  return login(username, password);
}

function author(firstname, lastname) {
  return {
    id: '0',
    ...(firstname ? { firstname } : {}),
    lastname,
    responsibility: 'primary',
  };
}

function copy(barcode, callNumber, siteId, price) {
  return {
    barcode,
    callNumber,
    siteId,
    borrowable: true,
    price,
  };
}

async function createPatron(patron) {
  const created = await call('POST', '/users', {
    token: state.token,
    body: {
      login: patron.login,
      password: READER_PASSWORD,
      firstname: patron.firstname,
      lastname: patron.lastname,
      email: patron.email,
      accountType: 'reader',
      sex: patron.sex,
      birthdate: patron.birthdate,
      language: 'french',
      addrStreet: patron.street,
      addrZipCode: patron.zip,
      addrCity: 'Lyon',
      phone: patron.phone,
      barcode: patron.barcode,
      guardianId: patron.guardianId,
      expiryAt: '2027-12-31T22:00:00Z',
    },
  });
  await acceptInitialPassword(patron.login, READER_PASSWORD);
  return idOf(created);
}

async function createBiblio(work, sites) {
  const items = work.copies.map((item, index) =>
    copy(
      item.barcode,
      item.callNumber ?? (index === 0 ? work.callNumber : `${work.callNumber} ${index + 1}`),
      item.site === 'annex' ? sites.annexId : sites.mainId,
      item.price ?? work.price ?? '12.90',
    ),
  );
  const record = await call('POST', '/biblios?allowDuplicateIsbn=false', {
    token: state.token,
    body: {
      title: work.title,
      mediaType: work.mediaType,
      lang: work.lang ?? 'french',
      isbn: work.isbn,
      dewey: work.dewey,
      subject: work.subject,
      publicationDate: work.year,
      pageExtent: work.pages,
      audienceType: work.audience ?? 'adult',
      abstract: work.abstract,
      keywords: work.keywords,
      authors: [author(work.firstname, work.lastname)],
      edition: {
        publisherName: work.publisher,
        placeOfPublication: work.place ?? 'Paris',
        date: work.year,
      },
      series: work.series
        ? [{ name: work.series, volumeNumber: work.volume ?? undefined }]
        : undefined,
      items,
    },
  });
  const biblio = record.biblio ?? record;
  const createdItems = biblio.items ?? [];
  return {
    ...work,
    id: idOf(biblio),
    items: createdItems.map((item, index) => ({
      id: idOf(item),
      barcode: item.barcode ?? items[index]?.barcode,
      site: work.copies[index]?.site ?? 'main',
    })),
  };
}

async function seed() {
  const health = await call('GET', '/health');
  if (health.setup?.needFirstSetup) {
    const setup = await call('POST', '/first_setup', {
      body: {
        admin: {
          login: ADMIN.login,
          password: ADMIN.password,
          firstname: 'Alex',
          lastname: 'Morel',
          email: 'alex.morel@example.invalid',
          sex: 'm',
          birthdate: '1984-05-20',
          language: 'french',
        },
        library: LIBRARY,
      },
    });
    state.token = setup.token;
  } else {
    state.token = await login(ADMIN.login, ADMIN.password);
  }

  const me = await call('GET', '/auth/me', { token: state.token });
  state.adminId = idOf(me.id ?? me.user?.id);

  const sites = rowsOf(await call('GET', '/sites', { token: state.token }));
  const main = sites.find((site) => site.default) ?? sites[0];
  const mainId = idOf(main);
  await call('PUT', `/sites/${mainId}`, {
    token: state.token,
    body: { name: 'Médiathèque du Parc' },
  });

  let annex = sites.find((site) => site.name === 'Annexe du Quai');
  if (!annex) {
    // 001_initial_schema.sql inserts sites.id = 1 without setval. The first
    // nextval still returns 1 (23505). nextval is not rolled back, so retry.
    try {
      annex = await call('POST', '/sites', { token: state.token, body: { name: 'Annexe du Quai' } });
    } catch (error) {
      if (!String(error.message).includes('-> 500')) throw error;
      annex = await call('POST', '/sites', { token: state.token, body: { name: 'Annexe du Quai' } });
    }
  }
  const annexId = idOf(annex);
  const siteIds = { mainId, annexId };

  const users = rowsOf(await call('GET', '/users?login=camille.martin', { token: state.token }));
  const existingAdult = users.find((user) => user.login === ADULT.login);
  if (existingAdult) {
    state.adultId = idOf(existingAdult);
    const childRows = rowsOf(await call('GET', '/users?login=ines.martin', { token: state.token }));
    state.childId = idOf(childRows.find((user) => user.login === CHILD.login));
    await acceptInitialPassword(ADULT.login, ADULT.password);
    await acceptInitialPassword(CHILD.login, CHILD.password);
    const biblios = rowsOf(await call('GET', '/biblios?title=Misérables&perPage=5', { token: state.token }));
    state.recordId = idOf(biblios[0]);
    return;
  }

  const patrons = [
    { login: ADULT.login, firstname: 'Camille', lastname: 'Martin', sex: 'f', birthdate: '1988-03-12', barcode: ADULT.barcode, street: '14 rue Burdeau', zip: 69001, phone: '06 00 10 01 01', email: 'camille.martin@example.invalid' },
    { login: 'julien.moreau', firstname: 'Julien', lastname: 'Moreau', sex: 'm', birthdate: '1979-11-03', barcode: 'JUL-1003', street: '8 montée de la Grande-Côte', zip: 69001, phone: '06 00 10 01 03', email: 'julien.moreau@example.invalid' },
    { login: 'lea.bernard', firstname: 'Léa', lastname: 'Bernard', sex: 'f', birthdate: '1994-06-21', barcode: 'LEA-1004', street: '27 quai Saint-Vincent', zip: 69001, phone: '06 00 10 01 04', email: 'lea.bernard@example.invalid' },
    { login: 'helene.garnier', firstname: 'Hélène', lastname: 'Garnier', sex: 'f', birthdate: '1952-01-18', barcode: 'HEL-1005', street: '3 place Sathonay', zip: 69001, phone: '06 00 10 01 05', email: 'helene.garnier@example.invalid' },
    { login: 'marc.lefevre', firstname: 'Marc', lastname: 'Lefèvre', sex: 'm', birthdate: '1985-09-09', barcode: 'MRC-1006', street: '19 rue Lanterne', zip: 69001, phone: '06 00 10 01 06', email: 'marc.lefevre@example.invalid' },
    { login: 'amina.benali', firstname: 'Amina', lastname: 'Benali', sex: 'f', birthdate: '1991-02-14', barcode: 'AMI-1007', street: '6 rue Terme', zip: 69001, phone: '06 00 10 01 07', email: 'amina.benali@example.invalid' },
    { login: 'thomas.rousseau', firstname: 'Thomas', lastname: 'Rousseau', sex: 'm', birthdate: '2000-07-30', barcode: 'THO-1008', street: '42 rue de la Martinière', zip: 69001, phone: '06 00 10 01 08', email: 'thomas.rousseau@example.invalid' },
    { login: 'chloe.dubois', firstname: 'Chloé', lastname: 'Dubois', sex: 'f', birthdate: '1983-12-05', barcode: 'CHL-1009', street: '11 rue des Capucins', zip: 69001, phone: '06 00 10 01 09', email: 'chloe.dubois@example.invalid' },
    { login: 'paul.garnier', firstname: 'Paul', lastname: 'Garnier', sex: 'm', birthdate: '1996-04-27', barcode: 'PAU-1010', street: '3 place Sathonay', zip: 69001, phone: '06 00 10 01 10', email: 'paul.garnier@example.invalid' },
    { login: 'nina.chen', firstname: 'Nina', lastname: 'Chen', sex: 'f', birthdate: '1998-08-16', barcode: 'NIN-1011', street: '15 rue Royale', zip: 69001, phone: '06 00 10 01 11', email: 'nina.chen@example.invalid' },
    { login: 'sophie.lambert', firstname: 'Sophie', lastname: 'Lambert', sex: 'f', birthdate: '1974-10-02', barcode: 'SOP-1012', street: '9 rue Paul Chenavard', zip: 69001, phone: '06 00 10 01 12', email: 'sophie.lambert@example.invalid' },
  ];

  const patronIds = {};
  for (const patron of patrons) {
    patronIds[patron.login] = await createPatron(patron);
  }
  state.adultId = patronIds[ADULT.login];
  state.childId = await createPatron({
    login: CHILD.login,
    firstname: 'Inès',
    lastname: 'Martin',
    sex: 'f',
    birthdate: '2016-04-02',
    barcode: CHILD.barcode,
    street: '14 rue Burdeau',
    zip: 69001,
    phone: '06 00 10 01 02',
    email: 'ines.martin@example.invalid',
    guardianId: state.adultId,
  });

  let isbnSequence = 100100;
  const nextIsbn = (prefix) => {
    isbnSequence += 1;
    return isbn13(`${prefix}${String(isbnSequence).padStart(6, '0')}`);
  };

  const works = [
    {
      key: 'miserables',
      title: 'Les Misérables',
      firstname: 'Victor',
      lastname: 'Hugo',
      year: '2019',
      publisher: 'Gallimard',
      dewey: '843.7',
      callNumber: 'R HUGO mis',
      subject: 'Roman historique — France — XIXe siècle',
      pages: '1488 p.',
      price: '14.50',
      isbn: nextIsbn('978207'),
      abstract: 'Roman de Victor Hugo publié en 1862. Jean Valjean, Cosette et le Paris du XIXe siècle.',
      keywords: ['roman', 'XIXe siècle', 'Paris'],
      copies: [
        { site: 'main', barcode: '314000001001' },
        { site: 'main', barcode: '314000001002' },
        { site: 'annex', barcode: '314000001003' },
      ],
    },
    {
      key: 'alice',
      title: 'Alice au pays des merveilles',
      firstname: 'Lewis',
      lastname: 'Carroll',
      year: '2015',
      publisher: 'Gallimard Jeunesse',
      dewey: '843',
      callNumber: 'J CARR ali',
      audience: 'children',
      lang: 'french',
      subject: 'Conte — jeunesse',
      pages: '176 p.',
      price: '8.90',
      isbn: nextIsbn('978207'),
      copies: [
        { site: 'main', barcode: '314000001011' },
        { site: 'annex', barcode: '314000001012' },
      ],
    },
    {
      key: 'belami',
      title: 'Bel-Ami',
      firstname: 'Guy de',
      lastname: 'Maupassant',
      year: '2018',
      publisher: 'Le Livre de Poche',
      dewey: '843.8',
      callNumber: 'R MAUP bel',
      pages: '416 p.',
      isbn: nextIsbn('978225'),
      copies: [{ site: 'main', barcode: '314000001021' }],
    },
    {
      key: 'candide',
      title: 'Candide',
      firstname: '',
      lastname: 'Voltaire',
      year: '2016',
      publisher: 'Flammarion',
      dewey: '843.5',
      callNumber: 'R VOLT can',
      pages: '192 p.',
      isbn: nextIsbn('978208'),
      copies: [
        { site: 'main', barcode: '314000001031' },
        { site: 'annex', barcode: '314000001032' },
      ],
    },
    {
      key: 'bovary',
      title: 'Madame Bovary',
      firstname: 'Gustave',
      lastname: 'Flaubert',
      year: '2020',
      publisher: 'Folio',
      dewey: '843.8',
      callNumber: 'R FLAU bov',
      pages: '512 p.',
      isbn: nextIsbn('978207'),
      copies: [{ site: 'main', barcode: '314000001041' }, { site: 'annex', barcode: '314000001042' }],
    },
    {
      key: 'germinal',
      title: 'Germinal',
      firstname: 'Émile',
      lastname: 'Zola',
      year: '2017',
      publisher: 'Gallimard',
      dewey: '843.8',
      callNumber: 'R ZOLA ger',
      pages: '592 p.',
      series: 'Les Rougon-Macquart',
      volume: 13,
      isbn: nextIsbn('978207'),
      copies: [{ site: 'main', barcode: '314000001051' }, { site: 'main', barcode: '314000001052' }],
    },
    {
      key: 'pride',
      title: 'Orgueil et Préjugés',
      firstname: 'Jane',
      lastname: 'Austen',
      year: '2014',
      publisher: 'Penguin',
      place: 'London',
      dewey: '823.7',
      callNumber: 'R AUST org',
      lang: 'french',
      pages: '432 p.',
      isbn: nextIsbn('978014'),
      copies: [{ site: 'main', barcode: '314000001061' }, { site: 'annex', barcode: '314000001062' }],
    },
    {
      key: 'tour',
      title: 'Le Tour du monde en quatre-vingts jours',
      firstname: 'Jules',
      lastname: 'Verne',
      year: '2018',
      publisher: 'Hachette',
      dewey: '843.8',
      callNumber: 'R VERN tou',
      series: 'Voyages extraordinaires',
      pages: '320 p.',
      isbn: nextIsbn('978201'),
      copies: [{ site: 'main', barcode: '314000001071' }, { site: 'annex', barcode: '314000001072' }],
    },
    {
      key: 'lieues',
      title: 'Vingt mille lieues sous les mers',
      firstname: 'Jules',
      lastname: 'Verne',
      year: '2012',
      publisher: 'Hachette',
      dewey: '843.8',
      callNumber: 'R VERN vin',
      series: 'Voyages extraordinaires',
      pages: '544 p.',
      isbn: nextIsbn('978201'),
      copies: [{ site: 'main', barcode: '314000001081' }],
    },
    {
      key: 'notredame',
      title: 'Notre-Dame de Paris',
      firstname: 'Victor',
      lastname: 'Hugo',
      year: '2019',
      publisher: 'Le Livre de Poche',
      dewey: '843.7',
      callNumber: 'R HUGO not',
      pages: '704 p.',
      isbn: nextIsbn('978225'),
      copies: [{ site: 'main', barcode: '314000001091' }, { site: 'annex', barcode: '314000001092' }],
    },
    {
      key: 'rouge',
      title: 'Le Rouge et le Noir',
      firstname: '',
      lastname: 'Stendhal',
      year: '2015',
      publisher: 'Folio',
      dewey: '843.7',
      callNumber: 'R STEN rou',
      pages: '640 p.',
      isbn: nextIsbn('978207'),
      copies: [{ site: 'main', barcode: '314000001101' }],
    },
    {
      key: 'mousquetaires',
      title: 'Les Trois Mousquetaires',
      firstname: 'Alexandre',
      lastname: 'Dumas',
      year: '2021',
      publisher: 'Gallimard',
      dewey: '843.7',
      callNumber: 'R DUMA tro',
      pages: '880 p.',
      isbn: nextIsbn('978207'),
      copies: [{ site: 'main', barcode: '314000001111' }],
    },
    {
      key: 'montecristo',
      title: 'Le Comte de Monte-Cristo',
      firstname: 'Alexandre',
      lastname: 'Dumas',
      year: '2016',
      publisher: 'Le Livre de Poche',
      dewey: '843.7',
      callNumber: 'R DUMA com',
      pages: '1248 p.',
      isbn: nextIsbn('978225'),
      copies: [{ site: 'main', barcode: '314000001121' }, { site: 'annex', barcode: '314000001122' }],
    },
    {
      key: 'goriot',
      title: 'Le Père Goriot',
      firstname: 'Honoré de',
      lastname: 'Balzac',
      year: '2013',
      publisher: 'Flammarion',
      dewey: '843.7',
      callNumber: 'R BALZ gor',
      series: 'La Comédie humaine',
      pages: '384 p.',
      isbn: nextIsbn('978208'),
      copies: [{ site: 'main', barcode: '314000001131' }],
    },
    {
      key: 'fleurs',
      title: 'Les Fleurs du mal',
      firstname: 'Charles',
      lastname: 'Baudelaire',
      year: '2008',
      publisher: 'Gallimard',
      dewey: '841.8',
      callNumber: 'R BAUD fle',
      audience: 'adultSerious',
      pages: '256 p.',
      isbn: nextIsbn('978207'),
      copies: [{ site: 'main', barcode: '314000001141' }],
    },
    {
      key: 'contes',
      title: 'Contes de Perrault',
      firstname: 'Charles',
      lastname: 'Perrault',
      year: '2011',
      publisher: 'Gallimard Jeunesse',
      dewey: '843',
      callNumber: 'J PERR con',
      audience: 'children',
      pages: '192 p.',
      price: '7.50',
      isbn: nextIsbn('978207'),
      copies: [{ site: 'main', barcode: '314000001151' }, { site: 'annex', barcode: '314000001152' }],
    },
    {
      key: 'fables',
      title: 'Fables',
      firstname: 'Jean de',
      lastname: 'La Fontaine',
      year: '2010',
      publisher: 'Flammarion',
      dewey: '841.4',
      callNumber: 'J LAFO fab',
      audience: 'children',
      pages: '288 p.',
      isbn: nextIsbn('978208'),
      copies: [{ site: 'main', barcode: '314000001161' }],
    },
    {
      key: 'quichotte',
      title: 'Don Quichotte',
      firstname: 'Miguel de',
      lastname: 'Cervantès',
      year: '2009',
      publisher: 'Le Livre de Poche',
      dewey: '863.3',
      callNumber: 'R CERV don',
      pages: '1056 p.',
      isbn: nextIsbn('978225'),
      copies: [{ site: 'annex', barcode: '314000001171' }],
    },
    {
      key: 'jane',
      title: 'Jane Eyre',
      firstname: 'Charlotte',
      lastname: 'Brontë',
      year: '2017',
      publisher: 'Penguin',
      place: 'London',
      dewey: '823.8',
      callNumber: 'R BRON jan',
      pages: '576 p.',
      isbn: nextIsbn('978014'),
      copies: [{ site: 'main', barcode: '314000001181' }],
    },
    {
      key: 'dracula',
      title: 'Dracula',
      firstname: 'Bram',
      lastname: 'Stoker',
      year: '2019',
      publisher: 'Penguin',
      place: 'London',
      dewey: '823.8',
      callNumber: 'R STOK dra',
      pages: '480 p.',
      isbn: nextIsbn('978014'),
      copies: [{ site: 'main', barcode: '314000001191' }],
    },
    {
      key: 'frankenstein',
      title: 'Frankenstein',
      firstname: 'Mary',
      lastname: 'Shelley',
      year: '2018',
      publisher: 'Folio',
      dewey: '823.7',
      callNumber: 'R SHEL fra',
      pages: '352 p.',
      isbn: nextIsbn('978207'),
      copies: [{ site: 'annex', barcode: '314000001201' }],
    },
    {
      key: 'cyrano',
      title: 'Cyrano de Bergerac',
      firstname: 'Edmond',
      lastname: 'Rostand',
      year: '2014',
      publisher: 'Gallimard',
      dewey: '842.8',
      callNumber: 'R ROST cyr',
      pages: '288 p.',
      isbn: nextIsbn('978207'),
      copies: [{ site: 'main', barcode: '314000001211' }],
    },
    {
      key: 'nemo',
      title: 'Little Nemo au pays de Slumberland',
      firstname: 'Winsor',
      lastname: 'McCay',
      year: '2016',
      publisher: 'Delcourt',
      mediaType: 'comics',
      dewey: '741.5',
      callNumber: 'BD MCCA nem',
      audience: 'general',
      pages: '96 p.',
      isbn: nextIsbn('978275'),
      copies: [{ site: 'main', barcode: '314000001221' }],
    },
    {
      key: 'cahiers',
      title: 'Cahiers du Parc',
      firstname: '',
      lastname: 'Rédaction du Parc',
      year: '2026',
      publisher: 'Médiathèque du Parc',
      mediaType: 'periodic',
      dewey: '050',
      callNumber: 'PER PARC',
      audience: 'general',
      subject: 'Revue locale fictive',
      pages: 'n° 48',
      copies: [{ site: 'main', barcode: '314000001231' }],
    },
    {
      key: 'beethoven',
      title: 'Symphonie n° 5',
      firstname: 'Ludwig van',
      lastname: 'Beethoven',
      year: '2011',
      publisher: 'Harmonia Mundi',
      mediaType: 'audioMusicCd',
      dewey: '784.2',
      callNumber: 'CD BEET 5',
      audience: 'general',
      isbn: isbn13('370018100201'),
      copies: [{ site: 'main', barcode: '314000001241' }, { site: 'annex', barcode: '314000001242' }],
    },
    {
      key: 'vivaldi',
      title: 'Les Quatre Saisons',
      firstname: 'Antonio',
      lastname: 'Vivaldi',
      year: '2007',
      publisher: 'Naïve',
      mediaType: 'audioMusicCd',
      dewey: '784.2',
      callNumber: 'CD VIVA 4',
      audience: 'general',
      isbn: isbn13('370018100218'),
      copies: [{ site: 'main', barcode: '314000001251' }],
    },
    {
      key: 'mozart',
      title: 'La Flûte enchantée',
      firstname: 'Wolfgang Amadeus',
      lastname: 'Mozart',
      year: '2013',
      publisher: 'Deutsche Grammophon',
      mediaType: 'audioMusicCd',
      dewey: '782.1',
      callNumber: 'CD MOZA flu',
      audience: 'general',
      isbn: isbn13('370018100225'),
      copies: [{ site: 'main', barcode: '314000001261' }],
    },
    {
      key: 'lune',
      title: 'Le Voyage dans la Lune',
      firstname: 'Georges',
      lastname: 'Méliès',
      year: '2010',
      publisher: 'Lobster Films',
      mediaType: 'videoDvd',
      dewey: '791.43',
      callNumber: 'DVD MELI voy',
      audience: 'general',
      isbn: isbn13('370018200301'),
      copies: [{ site: 'main', barcode: '314000001271' }],
    },
    {
      key: 'metropolis',
      title: 'Metropolis',
      firstname: 'Fritz',
      lastname: 'Lang',
      year: '2011',
      publisher: 'Universum Film',
      mediaType: 'videoDvd',
      dewey: '791.43',
      callNumber: 'DVD LANG met',
      audience: 'adult',
      isbn: isbn13('012345678905'),
      copies: [{ site: 'main', barcode: '314000001281' }, { site: 'annex', barcode: '314000001282' }],
    },
    {
      key: 'nosferatu',
      title: 'Nosferatu',
      firstname: 'F. W.',
      lastname: 'Murnau',
      year: '2008',
      publisher: 'Transit Film',
      mediaType: 'videoDvd',
      dewey: '791.43',
      callNumber: 'DVD MURN nos',
      audience: 'adult',
      isbn: isbn13('370018200325'),
      copies: [{ site: 'annex', barcode: '314000001291' }],
    },
  ];

  const created = {};
  for (const work of works) {
    created[work.key] = await createBiblio(
      { mediaType: 'printedText', ...work },
      siteIds,
    );
  }
  state.recordId = created.miserables.id;

  const itemId = (key, index = 0) => {
    const id = created[key].items[index]?.id;
    if (!id) throw new Error(`Missing copy ${key}[${index}]`);
    return id;
  };

  const loans = [
    [state.adultId, itemId('miserables', 0)],
    [state.adultId, itemId('belami')],
    [state.adultId, itemId('candide')],
    [state.adultId, itemId('beethoven')],
    [state.childId, itemId('alice')],
    [patronIds['julien.moreau'], itemId('germinal')],
    [patronIds['lea.bernard'], itemId('jane')],
    [patronIds['helene.garnier'], itemId('bovary')],
    [patronIds['marc.lefevre'], itemId('dracula')],
  ];
  for (const [userId, loanItemId] of loans) {
    await call('POST', '/loans', { token: state.token, body: { userId, itemId: loanItemId } });
  }

  async function holdAndMaybeTransit(userId, biblioKey, pickupSiteId, { itemIndex = 0, ship = false, note } = {}) {
    const hold = await call('POST', '/holds', {
      token: state.token,
      body: {
        userId,
        biblioId: created[biblioKey].id,
        pickupSiteId,
        patronNote: note,
      },
    });
    if (pickupSiteId === annexId) {
      await call('POST', `/holds/${idOf(hold)}/transits`, {
        token: state.token,
        body: { itemId: itemId(biblioKey, itemIndex), toSiteId: annexId, ship },
      });
    }
    return hold;
  }

  await holdAndMaybeTransit(state.adultId, 'tour', annexId, {
    note: 'Retrait à l’annexe, en fin de journée',
    ship: false,
  });
  await holdAndMaybeTransit(patronIds['lea.bernard'], 'mousquetaires', annexId, {
    note: 'Pour un club de lecture',
    ship: true,
  });
  await holdAndMaybeTransit(patronIds['julien.moreau'], 'notredame', mainId, {
    note: 'Après le retour de l’exemplaire en cours',
  });
  await holdAndMaybeTransit(patronIds['helene.garnier'], 'contes', mainId, {
    note: 'Pour la lecture du mercredi',
  });
  await holdAndMaybeTransit(state.childId, 'fables', mainId);
  await holdAndMaybeTransit(patronIds['marc.lefevre'], 'rouge', annexId, {
    note: 'Retrait samedi',
  });

  const weeding = [
    [itemId('lieues'), 'Peu prêté depuis 2022'],
    [itemId('fleurs'), 'Reliure fragile'],
    [itemId('quichotte'), 'Doublon, édition ancienne'],
    [itemId('vivaldi'), 'Support rayé'],
  ];
  for (const [weedItemId, reason] of weeding) {
    await call('POST', `/items/${weedItemId}/weeding`, {
      token: state.token,
      body: { status: 'candidate', reason },
    });
  }

  const session = await call('POST', '/inventory/sessions', {
    token: state.token,
    body: {
      name: 'Romans adultes, décembre 2026',
      scopeSiteId: mainId,
      notes: 'Rayons R du rez-de-chaussée',
    },
  });
  const sessionId = idOf(session.session ?? session);
  for (const barcode of ['314000001002', '314000001052', '314000001061', '314000001091', '314000001121']) {
    await call('POST', `/inventory/sessions/${sessionId}/scan`, {
      token: state.token,
      body: { barcode },
    });
  }

  const lenderRivage = await call('POST', '/lenders', {
    token: state.token,
    body: {
      name: 'Bibliothèque de Rivage',
      contact: 'depots@example.invalid',
      replacementRateCents: 2500,
      notes: 'Établissement fictif. Dépôt de romans du domaine public.',
    },
  });
  const lenderCroix = await call('POST', '/lenders', {
    token: state.token,
    body: {
      name: 'Médiathèque de la Croix-Rousse',
      contact: 'depot.croix@example.invalid',
      replacementRateCents: 2000,
    },
  });
  await call('POST', '/deposit-batches', {
    token: state.token,
    body: {
      lenderId: idOf(lenderRivage),
      reference: 'RIVAGE-2026-A',
      siteId: mainId,
      arrivedOn: '2026-09-02',
      returnDueOn: '2027-03-02',
      notes: 'Romans du domaine public, lot d’automne',
    },
  });
  await call('POST', '/deposit-batches', {
    token: state.token,
    body: {
      lenderId: idOf(lenderCroix),
      reference: 'CRX-2026-03',
      siteId: annexId,
      arrivedOn: '2026-11-18',
      returnDueOn: '2027-05-18',
      notes: 'Documents jeunesse en dépôt à l’annexe',
    },
  });

  const vendorBooks = await call('POST', '/acquisitions/vendors', {
    token: state.token,
    body: { name: 'Librairie des Terreaux', code: 'TERREAUX', email: 'commandes@example.invalid' },
  });
  const vendorAudio = await call('POST', '/acquisitions/vendors', {
    token: state.token,
    body: { name: 'Atelier du Quai', code: 'QUAI', email: 'disque@example.invalid' },
  });
  const fundAdult = await call('POST', '/acquisitions/funds', {
    token: state.token,
    body: {
      code: 'ADULTES-2026',
      name: 'Fonds adultes 2026',
      fiscalYear: 2026,
      allocatedAmount: '8000.00',
      currency: 'EUR',
    },
  });
  await call('POST', '/acquisitions/funds', {
    token: state.token,
    body: {
      code: 'JEUNESSE-2026',
      name: 'Fonds jeunesse 2026',
      fiscalYear: 2026,
      allocatedAmount: '2500.00',
      currency: 'EUR',
    },
  });
  await call('POST', '/acquisitions/orders', {
    token: state.token,
    body: {
      vendorId: idOf(vendorBooks),
      fundId: idOf(fundAdult),
      orderNumber: 'CMD-2026-014',
      notes: 'Compléments classiques, domaine public',
      lines: [
        { title: 'Salammbô', isbn: isbn13('978207100401'), quantity: 1, unitPrice: '9.50', currency: 'EUR' },
        { title: "L'Assommoir", isbn: isbn13('978207100418'), quantity: 2, unitPrice: '8.90', currency: 'EUR' },
        { title: 'La Chartreuse de Parme', isbn: isbn13('978207100425'), quantity: 1, unitPrice: '11.20', currency: 'EUR' },
      ],
    },
  });
  await call('POST', '/acquisitions/orders', {
    token: state.token,
    body: {
      vendorId: idOf(vendorAudio),
      fundId: idOf(fundAdult),
      orderNumber: 'CMD-2026-015',
      notes: 'Musique classique, rééditions',
      lines: [
        { title: 'Requiem', isbn: isbn13('370018100401'), quantity: 1, unitPrice: '16.00', currency: 'EUR' },
        { title: 'Le Livre de la jungle', isbn: isbn13('978207100432'), quantity: 2, unitPrice: '7.90', currency: 'EUR' },
      ],
    },
  });

  const camilleToken = await login(ADULT.login, ADULT.password);
  await call('POST', '/suggestions', {
    token: camilleToken,
    body: {
      title: 'Illusions perdues',
      author: 'Honoré de Balzac',
      comment: 'Pour le club de lecture de janvier.',
    },
  });
  const julienToken = await login('julien.moreau', READER_PASSWORD);
  await call('POST', '/suggestions', {
    token: julienToken,
    body: {
      title: 'Les Contemplations',
      author: 'Victor Hugo',
      comment: 'L’édition Folio n’est plus en rayon.',
    },
  });
}

async function setAccountLanguage(username, password, language) {
  const token = await login(username, password);
  if (username === ADMIN.login) state.token = token;
  // PUT /users/{id} leaves language unchanged. The profile route stores it.
  await call('PUT', '/auth/profile', { token, body: { language } });
}

const markers = {
  desk: 'Camille',
  record: 'Les Misérables',
  catalogue: 'Alice',
  holds: 'quatre-vingts',
  settings: 'Médiathèque du Parc',
  'opac-loans': 'Misérables',
  deposits: 'RIVAGE',
  acquisitions: 'CMD-2026-014',
  weeding: 'Vingt mille',
  inventory: 'décembre 2026',
  patrons: 'Inès',
  transits: 'quatre-vingts',
};

async function waitForMarker(page, shot, locale) {
  await page.waitForFunction((lang) => document.documentElement.lang === lang, locale, { timeout: 20000 });
  const marker = markers[shot.name];
  await page.waitForFunction((text) => {
    if (document.body.innerText.includes(text)) return true;
    return [...document.querySelectorAll('input, textarea')].some((field) => field.value.includes(text));
  }, marker, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelectorAll('.animate-spin').length === 0, null, {
    timeout: 20000,
  });
  await page.evaluate(() => document.fonts.ready);
}

async function noteFrame(page, label) {
  const report = await page.evaluate(() => {
    const alerts = [...document.querySelectorAll('[role="alert"]')]
      .map((node) => node.innerText.trim())
      .filter(Boolean);
    const root = document.documentElement;
    return {
      lang: root.lang,
      overflow: root.scrollWidth - root.clientWidth,
      alerts,
    };
  });
  if (report.overflow > 2 || report.alerts.length > 0) {
    issues.push({ label, ...report });
    console.warn(label, report);
  }
}

async function shoot(page, file) {
  const png = await page.screenshot({ type: 'png', animations: 'disabled' });
  await sharp(png).webp({ quality: 82 }).toFile(file);
}

async function openAs(page, username, password) {
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
  const form = page.locator('#reader-login-form');
  const toggle = page.locator('button[aria-controls="reader-login-form"]');
  // The form is in the document at every width. Below `lg` it stays hidden
  // until the reader opens it; at desktop width the toggle itself is hidden.
  await Promise.race([
    form.waitFor({ state: 'visible', timeout: 15000 }),
    toggle.waitFor({ state: 'visible', timeout: 15000 }),
  ]);
  if (!(await form.isVisible())) {
    await toggle.click();
    await form.waitFor({ state: 'visible' });
  }
  await page.locator('input[autocomplete="username"]').fill(username);
  await page.locator('input[autocomplete="current-password"]').fill(password);
  await page.locator('#reader-login-form button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.endsWith('/') && !url.pathname.endsWith('/login'), {
    timeout: 20000,
  });
  if (page.url().includes('change-password')) {
    throw new Error(`Password change required for ${username}`);
  }
  await page.waitForTimeout(400);
}

async function prepare(page, shot, locale) {
  if (shot.prepare === 'desk') {
    await page.goto(`${base}/loans`, { waitUntil: 'domcontentloaded' });
    const field = page.locator('input[name="userBarcode"]');
    await field.waitFor({ timeout: 15000 });
    await field.fill(ADULT.barcode);
    await field.press('Enter');
  } else if (shot.prepare === 'record') {
    await page.goto(`${base}/biblios/${state.recordId}`, { waitUntil: 'domcontentloaded' });
  } else if (shot.prepare === 'patron-record') {
    await page.goto(`${base}/users/${state.childId}`, { waitUntil: 'domcontentloaded' });
  } else if (shot.prepare === 'inventory') {
    await page.goto(`${base}${shot.path}`, { waitUntil: 'domcontentloaded' });
    await waitForMarker(page, shot, locale);
    await page.getByRole('button', { name: markers.inventory }).click();
    await page.locator('h1', { hasText: markers.inventory }).waitFor({ timeout: 15000 });
  } else {
    await page.goto(`${base}${shot.path}`, { waitUntil: 'domcontentloaded' });
  }
  await waitForMarker(page, shot, locale);
  if (shot.name === 'patrons') {
    // The name and audience badge stay in the page header. The guardian sits
    // in the scrolling form, so bring that block into the card without opening
    // a slip or another patron's loans.
    const guardian = page.getByText(/Responsable légal|Legal guardian/).first();
    await guardian.waitFor({ state: 'attached', timeout: 10000 });
    await guardian.evaluate((el) => {
      const heading = document.querySelector('h1');
      let node = el.parentElement;
      while (node) {
        const style = getComputedStyle(node);
        const scrolls = /(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 8;
        // Only the form pane. Scrolling a shell that also holds the title
        // would push the patron's name and audience badge off the phone screen.
        if (scrolls && !(heading && node.contains(heading))) {
          const top = el.getBoundingClientRect().top - node.getBoundingClientRect().top + node.scrollTop;
          node.scrollTop = Math.max(0, top - 12);
          return;
        }
        node = node.parentElement;
      }
    });
  }
  await page.waitForTimeout(250);
}

async function captureLocale(browser, locale) {
  const language = locale === 'en' ? 'english' : 'french';
  await setAccountLanguage(ADMIN.login, ADMIN.password, language);
  await setAccountLanguage(ADULT.login, ADULT.password, language);
  await setAccountLanguage(CHILD.login, CHILD.password, language);

  for (const theme of ['light', 'dark']) {
    for (const viewport of [
      { suffix: '', width: 1440, height: 900, scale: 1 },
      { suffix: '-mobile', width: 390, height: 844, scale: 2 },
    ]) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        deviceScaleFactor: viewport.scale,
        locale: locale === 'en' ? 'en-GB' : 'fr-FR',
        colorScheme: theme,
      });
      await context.addInitScript((value) => {
        localStorage.setItem('theme', value);
        document.documentElement.classList.toggle('dark', value === 'dark');
      }, theme);
      const page = await context.newPage();
      const who = (shot) => (shot.prepare === 'patron' ? ADULT : ADMIN);
      let signed = null;
      const only = process.env.CAPTURE_ONLY?.split(',').filter(Boolean);
      const selected = only?.length ? shots.filter((shot) => only.includes(shot.name)) : shots;
      for (const shot of selected) {
        const account = who(shot);
        const key = account.login;
        if (signed !== key) {
          await context.clearCookies();
          await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
          await page.evaluate((value) => {
            localStorage.removeItem('token');
            localStorage.removeItem('auth_token');
            sessionStorage.clear();
            localStorage.setItem('theme', value);
          }, theme);
          await openAs(page, account.login, account.password);
          signed = key;
        }
        await prepare(page, shot, locale);
        const dir = path.join(root, 'public/screens', locale, theme);
        await mkdir(dir, { recursive: true });
        const file = path.join(dir, `${shot.name}${viewport.suffix}.webp`);
        await shoot(page, file);
        await noteFrame(page, `${locale} ${theme} ${shot.name}${viewport.suffix}`);
        console.log(`${locale} ${theme} ${shot.name}${viewport.suffix}`);
      }
      await context.close();
    }
  }
}

const browser = await chromium.launch({ headless: true });
try {
  await seed();
  await captureLocale(browser, 'fr');
  await captureLocale(browser, 'en');
} finally {
  await browser.close();
}

if (issues.length > 0) {
  console.error(`Capture issues: ${issues.length}`);
  for (const issue of issues) console.error(JSON.stringify(issue));
  process.exitCode = 1;
}
