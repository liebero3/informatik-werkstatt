// @oide:locked-start
public class DruckerWarteschlange {
  private Queue<String> auftraege;
  private int anzahl;

  public DruckerWarteschlange() {
    this.auftraege = new Queue<String>();
    this.anzahl = 0;
  }
// @oide:locked-end

  /**
   * Fügt einen gültigen Druckauftrag (nicht null, nicht leer) ans Ende der Warteschlange an.
   */
  public void auftragHinzufuegen(String dateiname) {
    if (dateiname == null || dateiname.length() == 0) {
      return;
    }
    this.auftraege.enqueue(dateiname);
    this.anzahl = this.anzahl + 1;
  }

  /**
   * Entfernt den ältesten Druckauftrag nach FIFO und gibt dessen Dateinamen zurück.
   * Ist die Warteschlange leer, wird null zurückgegeben.
   */
  public String naechsterAuftrag() {
    if (this.auftraege.isEmpty()) {
      return null;
    }
    String dokument = this.auftraege.front();
    this.auftraege.dequeue();
    this.anzahl = this.anzahl - 1;
    return dokument;
  }

  public boolean istLeer() {
    return this.auftraege.isEmpty();
  }

  public int anzahlAuftraege() {
    return this.anzahl;
  }
}
