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
    // TODO: Ungültige Eingaben ignorieren, sonst in auftraege einfügen und anzahl erhöhen.
  }

  /**
   * Entfernt den ältesten Druckauftrag nach FIFO und gibt dessen Dateinamen zurück.
   * Ist die Warteschlange leer, wird null zurückgegeben.
   */
  public String naechsterAuftrag() {
    // TODO: Erstes Element mit front() lesen, mit dequeue() entfernen und anzahl anpassen.
    return null;
  }

  public boolean istLeer() {
    return this.auftraege.isEmpty();
  }

  public int anzahlAuftraege() {
    return this.anzahl;
  }
}
