# @oide:locked-start
import turtle


def zeichne_quadrat(t, laenge):
    for _ in range(4):
        t.forward(laenge)
        t.left(90)
# @oide:locked-end


def zeichne_bluete(t, anzahl, laenge):
    farben = ["#0072B2", "#E69F00", "#009E73", "#CC79A7"]
    drehwinkel = 360.0 / anzahl
    for index in range(anzahl):
        t.pencolor(farben[index % len(farben)])
        zeichne_quadrat(t, laenge)
        t.left(drehwinkel)


def main():
    t = turtle.Turtle()
    t.pensize(2)
    zeichne_bluete(t, 12, 70)


if __name__ == "__main__":
    main()
