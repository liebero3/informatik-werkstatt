# @oide:locked-start
from werkstatt import Turtle


def zeichne_quadrat(t, laenge):
    for _ in range(4):
        t.forward(laenge)
        t.left(90)
# @oide:locked-end


def zeichne_bluete(t, anzahl, laenge):
    # TODO: Zeichne `anzahl` gedrehte Quadrate als geometrische Blüte.
    pass


def main():
    t = Turtle()
    t.set_color("#0072B2")
    t.set_width(2)
    zeichne_bluete(t, 12, 70)


main()
