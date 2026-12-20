import { classifyByTaxonomy, ClassificationResult } from "@gastos/expense-ai";
import type { Category, ExpenseData } from "../types";
import { localStamp, normalize } from "./gastos-input";

export interface Review {
  account: string;
  category: string;
  subcategory: string;
  merchant: string;
  warnings: string[];
  alternative?: string;
}

// Solo la búsqueda recibe esta copia. Decimales, fechas y nombres originales se conservan.
export function searchWords(value: string) {
  return value.replace(/[.,;:!?¿¡…()[\]{}"“”«»]+/gu, " ").replace(/\s+/g, " ").trim();
}

export function labelsFor(categories: Category[], category: string, subcategory: string | null) {
  const cat = categories.find((item) => item.id === category);
  const sub = cat?.subcategorias?.find((item) => item.id === subcategory);
  return {
    category: cat?.nombre || "Sin clasificar",
    subcategory: sub?.nombre || "Sin subcategoría",
  };
}

// Otra coincidencia directa debe quedar a la vista antes de que el orden del catálogo decida.
export function alternativeFor(text: string, categories: Category[], chosen: ClassificationResult) {
  if (!chosen.subcategoria) return "";
  const remaining = categories.map((cat) => cat.id !== chosen.categoria ? cat : {
    ...cat, subcategorias: cat.subcategorias?.filter((sub) => sub.id !== chosen.subcategoria),
  });
  const other = classifyByTaxonomy(text, remaining);
  if (!other?.subcategoria) return "";
  const labels = labelsFor(categories, other.categoria, other.subcategoria);
  return labels.category + " → " + labels.subcategory;
}

// Solo omite una cabecera redundante si el resto identifica la subcategoría o una sugerencia.
export function receiptDescription(text: string, category: string, term?: string | null) {
  const parts = text.match(/^([^,;:]+)[,;:]\s*(.+)$/u);
  if (!parts || !term || normalize(parts[1]) !== normalize(category)) return text;
  const rest = parts[2].trim();
  const words = " " + normalize(searchWords(rest)) + " ";
  if (!words.includes(" " + normalize(searchWords(term)) + " ")) return text;
  return rest.charAt(0).toLocaleUpperCase("es") + rest.slice(1);
}

export function previewExpense(e: ExpenseData, review: Review, payment?: string) {
  const clip = (text: string, max: number) => {
    const clean = text.replace(/\s+/g, " ").trim();
    return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
  };
  return [
    "Cuenta · " + clip(review.account, 60),
    "Monto · " + e.moneda + " " + e.monto.toFixed(2),
    "Descripción · " + clip(e.descripcion, 180),
    "Fecha · " + localStamp(e.fecha),
    "Categoría · " + clip(review.category, 66),
    "Subcategoría · " + clip(review.subcategory, 66),
    payment && "Pago · " + clip(payment, 48) + (e.metodoPago === "efectivo" ? " (bolsillo)" : " (banco)"),
    review.merchant && "Comercio o destinatario · " + clip(review.merchant, 76),
    review.alternative && "También coincide · " + clip(review.alternative, 90) + ". Revisa la categoría.",
    ...review.warnings.map((w) => "⚠️ " + w),
  ].filter(Boolean).join("\n");
}
