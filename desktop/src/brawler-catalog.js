import catalog from "../../assets/brawlers.json";
import { rosterKey } from "../roster.cjs";

export const brawlers = catalog.map(item => ({ ...item, key: rosterKey(item.name) }));
export const brawlersByKey = new Map(brawlers.map(item => [item.key, item]));
