import { Category, Subcategory } from "../types";
import { normalize } from "../utils/gastos-input";
import { Choice } from "../utils/bot-buttons";

type Option = { id: string; nombre: string };
export interface Menu {
  parent: Option | null;
  options: Option[];
  start: number;
}
// La lista completa va en un mensaje. Con nombres de 70 caracteres, 40 opciones caben en los 4096 de WhatsApp.
const size = 40;

export function categoryFrom(doc: FirebaseFirestore.DocumentSnapshot, uid: string): Category | null {
  const data = doc.data();
  if (!data || (data.userId && data.userId !== uid) || !data.nombre?.trim() ||
    data.archived || data.deletedAt || data.active === false ||
    data.status === "inactive" || data.status === "archived") return null;
  const subs = Array.isArray(data.subcategorias) ? data.subcategorias : [];
  return {
    id: doc.id, nombre: data.nombre,
    subcategorias: subs.filter((sub: Subcategory) => sub?.id && sub.nombre?.trim()),
  };
}

export function startMenu(choices: Option[], parent: Option | null = null): Menu {
  const options = choices.map(({ id, nombre }) => ({ id, nombre }))
    .sort((a, b) => a.nombre.localeCompare(b.nombre, "es") || a.id.localeCompare(b.id));
  if (parent) options.push({ id: "", nombre: "Sin subcategoría" });
  return { options, parent, start: 0 };
}

export function showMenu(menu: Menu, key: string) {
  const { options, parent, start } = menu;
  const page = options.slice(start, start + size);
  const names = page.map((o) => o.nombre.replace(/\s+/g, " ").trim().slice(0, 70));
  const choices: Choice[] = options.length <= 3 ? names.map((name, i) => ({
    id: "gd_pick_" + (i + 1) + "_" + key,
    title: name.length <= 20 && names.indexOf(name) === names.lastIndexOf(name) ? name : "Opción " + (i + 1),
  })) : [];
  const left = options.length - start - page.length;
  const nav = [
    left > 0 ? "Opciones que faltan: " + left + ". Escribe *más* para verlas." : "",
    start > 0 ? "Escribe *anterior* para ver las opciones previas." : "",
  ].filter(Boolean).join(" ");
  const message = [
    parent ? "*Elige una subcategoría de " + parent.nombre.slice(0, 70) + "*" : "*Elige una categoría*",
    names.map((name, i) => (i + start + 1) + ". " + name).join("\n"),
    nav,
    "Responde con el número o el nombre.",
    "*Volver* para regresar o *cancelar* para descartar. El gasto sigue sin guardar.",
  ].filter(Boolean).join("\n\n");
  return { message, choices };
}

export function pickOption(menu: Menu, value: string) {
  const text = normalize(value);
  if (/^\d+$/.test(text)) {
    const index = Number(text) - 1;
    return index >= menu.start && index < menu.start + size ? menu.options[index] : undefined;
  }
  const matches = menu.options.filter((o) => normalize(o.nombre) === text);
  return matches.length === 1 ? matches[0] : undefined;
}

export function turnPage(menu: Menu, value: string): Menu | null {
  const text = normalize(value);
  if (text === "mas" && menu.start + size < menu.options.length) return { ...menu, start: menu.start + size };
  if (text === "anterior" && menu.start > 0) return { ...menu, start: Math.max(0, menu.start - size) };
  return null;
}
