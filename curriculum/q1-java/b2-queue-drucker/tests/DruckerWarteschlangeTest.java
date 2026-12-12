public class DruckerWarteschlangeTest {
  private DruckerWarteschlange drucker;

  @BeforeEach
  public void setUp() {
    this.drucker = new DruckerWarteschlange();
  }

  @Test
  public void neueWarteschlangeIstLeer() {
    Assertions.assertTrue(this.drucker.istLeer(), "Neue Warteschlange muss leer sein");
    Assertions.assertEquals(0, this.drucker.anzahlAuftraege(), "Anfangsanzahl muss 0 sein");
    Assertions.assertNull(this.drucker.naechsterAuftrag(), "Leere Warteschlange liefert null");
    Assertions.assertEquals(0, this.drucker.anzahlAuftraege(), "Anzahl darf nicht negativ werden");
  }

  @Test
  public void verarbeitetAuftraegeNachFifoPrinzip() {
    this.drucker.auftragHinzufuegen("Arbeitsblatt.pdf");
    this.drucker.auftragHinzufuegen("Klausur.pdf");
    this.drucker.auftragHinzufuegen("Protokoll.pdf");

    Assertions.assertFalse(this.drucker.istLeer(), "Warteschlange darf nicht leer sein");
    Assertions.assertEquals(3, this.drucker.anzahlAuftraege(), "Drei Auftraege erwartet");

    Assertions.assertEquals("Arbeitsblatt.pdf", this.drucker.naechsterAuftrag(), "Erster FIFO-Auftrag");
    Assertions.assertEquals(2, this.drucker.anzahlAuftraege(), "Zwei verbleibende Auftraege");
    Assertions.assertEquals("Klausur.pdf", this.drucker.naechsterAuftrag(), "Zweiter FIFO-Auftrag");
    Assertions.assertEquals("Protokoll.pdf", this.drucker.naechsterAuftrag(), "Dritter FIFO-Auftrag");

    Assertions.assertTrue(this.drucker.istLeer(), "Warteschlange muss danach leer sein");
    Assertions.assertEquals(0, this.drucker.anzahlAuftraege(), "Anzahl muss wieder 0 sein");
    Assertions.assertNull(this.drucker.naechsterAuftrag(), "Danach muss null geliefert werden");
  }

  @Test
  public void ignoriertUngueltigeAuftraege() {
    this.drucker.auftragHinzufuegen(null);
    this.drucker.auftragHinzufuegen("");
    Assertions.assertTrue(this.drucker.istLeer(), "Ungueltige Namen duerfen nicht eingefuegt werden");
    Assertions.assertEquals(0, this.drucker.anzahlAuftraege(), "Anzahl bleibt 0");

    this.drucker.auftragHinzufuegen("Handout.pdf");
    Assertions.assertEquals(1, this.drucker.anzahlAuftraege(), "Gueltiger Auftrag zaehlt");
    Assertions.assertEquals("Handout.pdf", this.drucker.naechsterAuftrag(), "Gueltiger Auftrag abrufbar");
  }
}
