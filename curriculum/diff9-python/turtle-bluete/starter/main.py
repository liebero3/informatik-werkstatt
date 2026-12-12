# @oide:locked-start
import turtle


def zeichne_quadrat(t, laenge):
    for _ in range(4):
        t.forward(laenge)
        t.left(90)
# @oide:locked-end


def zeichne_bluete(t, anzahl, laenge):
    # TODO: Zeichne `anzahl` gedrehte Quadrate als geometrische Blüte.
    pass


def main():
    t = turtle.Turtle()
    t.pencolor("#0072B2")
    t.pensize(2)
    zeichne_bluete(t, 12, 70)


if __name__ == "__main__":
    main()
