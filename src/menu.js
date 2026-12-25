'use strict';

// Seed menu. Prices are in piasters (cents) so the server never does float math.
// `aliases` are only used by the MOCK=1 rule-based stand-in for the LLM.
const ITEMS = [
  {
    id: 'koshary',
    name: 'كشري',
    price_cents: 4500,
    available: true,
    options: ['وسط', 'سبايسي'],
    aliases: ['كشري', 'كشرى', 'كشريه'],
  },
  {
    id: 'hawawshi',
    name: 'حواوشي لحمة',
    price_cents: 7000,
    available: true,
    options: [],
    aliases: ['حواوشي', 'حواوشى', 'حواوش'],
  },
  {
    id: 'shish',
    name: 'شيش طاووق',
    price_cents: 11000,
    available: true,
    options: [],
    aliases: ['شيش', 'طاووق', 'شيش طاووق'],
  },
  {
    id: 'kofta',
    name: 'كفتة مشوية',
    price_cents: 12000,
    available: true,
    options: [],
    aliases: ['كفته', 'كفتة', 'كفته مشويه'],
  },
  {
    id: 'taameya',
    name: 'طعمية (٤ قطع)',
    price_cents: 2500,
    available: true,
    options: [],
    aliases: ['طعميه', 'طعمية', 'فلافل'],
  },
  {
    id: 'cola',
    name: 'كولا',
    price_cents: 2000,
    available: true,
    options: ['باردة', 'عادية'],
    aliases: ['كولا', 'كوكاكولا', 'بيبسي', 'مشروب غازي'],
  },
  {
    id: 'mango',
    name: 'عصير مانجة',
    price_cents: 3000,
    available: false,
    options: [],
    aliases: ['مانجه', 'مانجة', 'عصير مانجه', 'عصير مانجة'],
  },
  {
    id: 'om_ali',
    name: 'أم علي',
    price_cents: 5500,
    available: false,
    options: [],
    aliases: ['ام علي', 'أم علي', 'ام على', 'أم على'],
  },
];

const ALIASES_BY_ID = Object.fromEntries(ITEMS.map((it) => [it.id, it.aliases]));

module.exports = { ITEMS, ALIASES_BY_ID };
