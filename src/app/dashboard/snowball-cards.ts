import { cache } from "react";
import { readSnowballCards } from "@/lib/workflows/snowball-candidate-cards";

/** The menu and Quarantine count the same cards, so showing a page reads them once. */
export const readCardsOnce = cache(() => readSnowballCards());
