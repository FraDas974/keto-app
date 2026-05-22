#!/usr/bin/env python3
"""Convertit Ciqual 2025 XLSX en JSON compact pour l'app PWA."""
import json
import openpyxl

SRC = "/Users/franck/keto-app/ciqual_raw.xlsx"
OUT = "/Users/franck/keto-app/ciqual.json"

# Colonnes à extraire (index 0-based dans le XLSX)
# Format : (clé_courte, label, index_col, unité, est_glucides_total_pour_calcul_net)
COLS = [
    ("id",   "Code aliment",         6,  ""),
    ("n",    "Nom",                  7,  ""),
    ("c",    "Catégorie",            3,  ""),
    ("kcal", "Énergie",              10, "kcal"),
    # Note : "Glucides" Ciqual = glucides disponibles (hors fibres) — équivaut aux glucides nets keto
    ("g",    "Glucides nets",        16, "g"),
    ("p",    "Protéines",            15, "g"),
    ("l",    "Lipides",              17, "g"),
    ("f",    "Fibres",               26, "g"),
    ("sug",  "Sucres",               18, "g"),
    ("ags",  "AG saturés",           31, "g"),
    ("agm",  "AG mono-insaturés",    32, "g"),
    ("agp",  "AG poly-insaturés",    33, "g"),
    ("ala",  "Oméga-3 ALA",          44, "g"),
    ("epa",  "Oméga-3 EPA",          46, "g"),
    ("dha",  "Oméga-3 DHA",          47, "g"),
    ("col",  "Cholestérol",          48, "mg"),
    ("Ca",   "Calcium",              50, "mg"),
    ("Fe",   "Fer",                  53, "mg"),
    ("M",    "Magnésium",            55, "mg"),
    ("K",    "Potassium",            58, "mg"),
    ("Na",   "Sodium",               60, "mg"),
    ("Zn",   "Zinc",                 61, "mg"),
    ("VD",   "Vitamine D",           65, "µg"),
    ("VE",   "Vitamine E",           68, "mg"),
    ("VC",   "Vitamine C",           72, "mg"),
    ("VB12", "Vitamine B12",         82, "µg"),
]


def to_num(val):
    """Convertit une valeur Ciqual en float. Renvoie 0 si non numérique."""
    if val is None or val == "" or val == "-":
        return 0
    s = str(val).strip().replace(",", ".")
    # "traces" et autres mentions
    if s.lower() in ("traces", "tr"):
        return 0
    # "< 0.5" → on prend 0 (limite de détection)
    if s.startswith("<"):
        return 0
    try:
        n = float(s)
        # Arrondir intelligemment
        if n >= 100:
            return round(n)
        elif n >= 10:
            return round(n, 1)
        else:
            return round(n, 2)
    except ValueError:
        return 0


def main():
    print(f"Lecture {SRC}…")
    wb = openpyxl.load_workbook(SRC, read_only=True)
    ws = wb["composition nutritionnelle"]
    rows = ws.iter_rows(values_only=True)
    headers = next(rows)
    print(f"  {len(headers)} colonnes, {ws.max_row - 1} aliments")

    keys = [c[0] for c in COLS]
    items = []
    for row in rows:
        if not row[6]:  # alim_code vide → ligne vide
            continue
        entry = []
        for key, label, idx, unit in COLS:
            val = row[idx]
            if key in ("id", "n", "c"):
                # Nettoyer : remplacer sauts de ligne et espaces multiples
                s = str(val).strip() if val else ""
                s = " ".join(s.split())
                entry.append(s)
            else:
                entry.append(to_num(val))
        items.append(entry)

    print(f"  {len(items)} aliments extraits")

    payload = {
        "v": "2025-11-03",
        "src": "Ciqual 2025 (ANSES, France) — Etalab 2.0",
        "k": keys,          # ordre des champs
        "d": items,         # data
    }

    # Écriture compacte (sans indent)
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))

    import os
    size = os.path.getsize(OUT)
    print(f"  {OUT} écrit ({size/1024:.1f} KB)")


if __name__ == "__main__":
    main()
