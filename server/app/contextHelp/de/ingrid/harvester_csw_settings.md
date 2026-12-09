---
title: CSW Einstellungen
---
# CSW Einstellungen

Konfigurationsbereich für grundlegende Parameter zur Anbindung einer CSW-Quelle (Catalogue Service for the Web).

Die folgenden Felder stehen zur Verfügung:

# HTTP Methode (Pflichtfeld)

Definiert die HTTP-Methode für Anfragen an den CSW-Dienst.

**Beispielwert:** `POST`

# GetCapabilities URL (Pflichtfeld)

URL der GetCapabilities-Schnittstelle des CSW-Dienstes zur Abfrage von Metadaten.

**Beispielwert:** `https://gdk.gdi-de.org/gdi-de/srv/ger/csw`

# Harvesting Modus (Pflichtfeld)

Bestimmt das Verfahren zur Datenerfassung:
- Standard: Führt eine vereinfachte Abfrage durch, ohne enthaltene Dienste (z. B. WFS, WMS) aufzulösen.
- Separat (langsam): Zusätzliche Auflösung enthaltenen Dienste. Zeitintensiver, erlaubt jedoch die Definition der maximalen Dienste pro Anfrage.

# Max. Dienste pro Anfrage

Nur im Modus *Separat* relevant. Gibt die maximale Anzahl an Diensten an, die in einer Abfrage verarbeitet werden.

**Beispielwert:** `30`

# Max. Datensätze pro Anfrage (Pflichtfeld)

Legt fest, wie viele Datensätze pro Abfrage maximal abgerufen werden. Eine Bündelung kann den Harvesting-Prozess effizienter gestalten.

**Beispielwert:** `200`

# Metadaten anhand Themenkategorien gruppieren

Wenn aktiviert, werden Metadatensätze unter ihren Themenkategorien zusammengefasst. Dies ist relevant für die Anzeige im InGrid Portal, unter "Kataloge".
